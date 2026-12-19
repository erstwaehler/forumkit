import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { extractArchive } from './archive';
import { type DataLayout, type Ports, toVersionPins } from './config';
import { fail, O11yError } from './errors';
import {
  ARCHIVE_ROLES,
  type ArchiveAsset,
  assertCompatible,
  assertEnvironment,
  DATA_ROLES,
  type Manifest,
  manifestKey,
  type ObjectEntry,
  parseManifest,
} from './manifest';
import { DirObjectStage } from './objects';
import { type Context, dataDir, newId, refuseConcurrent, withOperation } from './ops';
import type { ProbeResult } from './probes';
import { type Runtime, SERVICES, type ServiceName, waitReady } from './runtime';
import {
  ensureDir,
  exists,
  isEmptyDir,
  removeTree,
  sha256File,
  treeInventory,
  writeJsonAtomic,
} from './util';

/** Everything restore needs from the outside world, so verification can be simulated in unit tests. */
export interface RestoreHarness {
  /** Isolated runtime for the verification stack (separate project, ports, data and no Collector). */
  verificationRuntime(layout: DataLayout, configDir: string): { runtime: Runtime; ports: Ports };
  runProbes(ports: Ports, baseline: Manifest['baseline']): Promise<ProbeResult[]>;
  listTsdbBlocks(prometheusDir: string): Promise<number>;
  grafanaIntegrity(databasePath: string): Promise<void>;
}

export type RestoreReport = {
  readonly restore_id: string;
  readonly backup_id: string;
  readonly environment: string;
  readonly started_at: string;
  readonly finished_at: string;
  readonly duration_seconds: number;
  readonly checks: { name: string; ok: boolean; detail: string }[];
  readonly passed: boolean;
};

const VERIFY_SERVICES: readonly ServiceName[] = SERVICES.filter((s) => s !== 'otel-collector');

export type RestoreOptions = {
  readonly manifestId: string;
  readonly expectedManifestSha256?: string;
  readonly restoreId?: string;
};

export async function loadManifest(
  ctx: Context,
  manifestId: string,
): Promise<{ manifest: Manifest; key: string }> {
  const key = manifestKey(ctx.archivePrefix, ctx.environment, manifestId);
  const head = await ctx.archive.head(key);
  if (head === undefined) {
    throw fail('integrity', 'manifest_missing', 'manifest not found in this environment archive');
  }
  // Manifests are write-once. A second version of the key means somebody wrote to it after publication:
  // refuse it rather than trust "latest". (An attacker who also deletes the original version is caught by the
  // sealed digest and by the approved digest pin, `--expect-sha256`.)
  const versions = await ctx.archive.versions(key);
  if (versions.length !== 1 || versions[0] !== head.versionId) {
    throw fail(
      'integrity',
      'manifest_versions',
      `manifest key has ${versions.length} versions; a write-once manifest must have exactly one`,
    );
  }
  const bytes = await ctx.archive.getBytes(key, head.versionId);
  const manifest = parseManifest(new TextDecoder().decode(bytes));
  return { manifest, key };
}

export function restoreLayout(ctx: Context, restoreId: string): DataLayout {
  const root = join(ctx.layout.restore, restoreId);
  return {
    root,
    data: join(root, 'data'),
    objects: join(root, 'objects'),
    // Secrets are never archived: the verification stack reuses the live secret sources.
    secrets: ctx.layout.secrets,
    targets: ctx.layout.targets,
    state: join(root, 'state'),
    archive: ctx.layout.archive,
    work: join(root, 'work'),
    restore: ctx.layout.restore,
  };
}

/** Any failure to read an archive object is an integrity failure: restore never proceeds on a guess. */
async function fetchVersion(
  ctx: Context,
  key: string,
  versionId: string,
  destination: string,
): Promise<void> {
  try {
    await ctx.archive.getToFile(key, versionId, destination);
  } catch (error) {
    if (error instanceof O11yError) {
      throw error;
    }
    throw fail('integrity', 'asset_unavailable', `archive object could not be read: ${key}`);
  }
}

async function downloadAndVerify(
  ctx: Context,
  asset: ArchiveAsset,
  destination: string,
): Promise<void> {
  await fetchVersion(ctx, asset.key, asset.version_id, destination);
  const actual = await sha256File(destination);
  if (actual !== asset.sha256) {
    throw fail(
      'integrity',
      'asset_checksum',
      `archive asset failed checksum verification: ${asset.key}`,
    );
  }
}

/**
 * Restore a specific manifest into a separate scratch tree and verify it in an isolated stack. It never
 * touches the live data directory, live ports, or the running deployment; cutover is a separate step.
 */
export async function restore(
  ctx: Context,
  harness: RestoreHarness,
  options: RestoreOptions,
): Promise<RestoreReport> {
  const restoreId = options.restoreId ?? newId('rs', ctx.clock);
  const started = ctx.clock.now();
  return withOperation(ctx, 'restore', { operationId: restoreId }, async (record) => {
    await refuseConcurrent(ctx, record.operation_id);
    const { manifest } = await loadManifest(ctx, options.manifestId);
    assertEnvironment(manifest, ctx.environment);
    if (
      options.expectedManifestSha256 !== undefined &&
      options.expectedManifestSha256 !== manifest.manifest_sha256
    ) {
      throw fail(
        'integrity',
        'manifest_pin_mismatch',
        'manifest digest does not match the approved digest',
      );
    }
    assertCompatible(manifest, toVersionPins(ctx.pins), 1);
    if (new Date(manifest.completed_at).getTime() > ctx.clock.now().getTime() + 60_000) {
      throw fail('integrity', 'manifest_from_future', 'manifest completion time is in the future');
    }

    const layout = restoreLayout(ctx, restoreId);
    if (!(await isEmptyDir(layout.root))) {
      throw fail(
        'precondition',
        'restore_target_not_empty',
        'restore scratch directory already exists',
      );
    }
    await ensureDir(layout.root);
    const checks: RestoreReport['checks'] = [];
    const add = (name: string, ok: boolean, detail: string): void => {
      checks.push({ name, ok, detail });
    };
    const download = join(layout.work, 'download');
    await ensureDir(download);

    let verifier: ReturnType<RestoreHarness['verificationRuntime']> | undefined;
    try {
      // 1. Archive integrity: every asset's bytes must hash to the manifest value before extraction.
      for (const role of ARCHIVE_ROLES) {
        const component = manifest.components[role];
        const file = join(download, `${role}.tar.gz`);
        await downloadAndVerify(ctx, component.archive, file);
        const target = role === 'config' ? join(layout.root, 'config') : dataDir(layout, role);
        await extractArchive(ctx.exec, file, target);
        const actual = await treeInventory(target);
        const expected = new Map(component.files.map((f) => [f.path, f.sha256]));
        const mismatched =
          actual.length !== expected.size ||
          actual.some((entry) => expected.get(entry.path) !== entry.sha256);
        if (mismatched) {
          throw fail(
            'integrity',
            'inventory_mismatch',
            `restored ${role} files differ from the manifest inventory`,
          );
        }
        const walPresent = component.wal_files.every((path) => expected.has(path));
        add(
          `archive:${role}`,
          walPresent,
          `${actual.length} files, ${component.wal_files.length} WAL/queue files`,
        );
        if (!walPresent) {
          throw fail(
            'integrity',
            'wal_missing',
            `${role} write-ahead state missing from the archive`,
          );
        }
      }

      // 2. Objects: cutoff-current state staged in a NEW prefix, never into the live object store.
      for (const inventory of manifest.object_inventories) {
        const file = join(download, `object-inventory-${inventory.store}.json`);
        await downloadAndVerify(ctx, inventory.inventory, file);
        const parsed = JSON.parse(await Bun.file(file).text()) as {
          entries: ObjectEntry[];
          source?: string;
        };
        if (!inventory.copied_objects) {
          // The store is S3 versions, not copied bytes: stage exactly the recorded versions into a NEW prefix.
          const makeStage = ctx.objectStages?.[inventory.store];
          if (makeStage === undefined) {
            throw fail(
              'precondition',
              'stage_unsupported',
              'no S3 object stage is configured for this inventory; refusing to restore without it',
            );
          }
          const stage = makeStage(restoreId);
          if (parsed.source === undefined || parsed.source !== stage.expectedSource) {
            throw fail(
              'precondition',
              'object_source_mismatch',
              'the inventory was taken from a different object store than the one configured',
            );
          }
          await stage.materialize(parsed.entries, async () => undefined);
          await stage.verify(parsed.entries);
          add(
            `objects:${inventory.store}`,
            true,
            `${parsed.entries.length} pinned versions staged and verified at ${stage.description}`,
          );
          continue;
        }
        const stage = new DirObjectStage(join(layout.objects, inventory.store));
        await stage.materialize(parsed.entries, async (entry, destination) => {
          const key = `${ctx.archivePrefix}/${ctx.environment}/objects/${entry.sha256}`;
          const head = await ctx.archive.head(key);
          if (head === undefined) {
            throw fail(
              'integrity',
              'object_missing',
              `referenced object copy is missing: ${entry.key}`,
            );
          }
          await fetchVersion(ctx, key, head.versionId, destination);
        });
        await stage.verify(parsed.entries);
        add(
          `objects:${inventory.store}`,
          true,
          `${parsed.entries.length} cutoff-current entries verified`,
        );
      }

      // 3. Offline integrity of restored databases.
      const blocks = await harness.listTsdbBlocks(dataDir(layout, 'prometheus'));
      add('prometheus:tsdb-list', true, `${blocks} blocks listed by the pinned promtool`);
      await harness.grafanaIntegrity(join(dataDir(layout, 'grafana'), 'grafana.db'));
      add('grafana:integrity_check', true, 'ok');

      // 4. Start the isolated verification stack (restored config revision, separate ports/project).
      verifier = harness.verificationRuntime(layout, join(layout.root, 'config'));
      for (const service of VERIFY_SERVICES) {
        await verifier.runtime.up([service]);
        await waitReady(verifier.runtime, service, ctx.clock);
      }
      add('runtime:ready', true, `${VERIFY_SERVICES.length} services ready on isolated ports`);

      // 5. Replay every recorded probe and compare with the pre-backup baseline.
      // Services report ready before replay/provisioning/rule loading settle; retry mismatches within a bound.
      // A probe that never matches still fails the restore.
      let probes = await harness.runProbes(verifier.ports, manifest.baseline);
      const probeDeadline = ctx.clock.now().getTime() + 300_000;
      while (probes.some((p) => !p.ok) && ctx.clock.now().getTime() < probeDeadline) {
        await ctx.clock.sleep(5000);
        probes = await harness.runProbes(verifier.ports, manifest.baseline);
      }
      for (const probe of probes) {
        add(`probe:${probe.name}`, probe.ok, probe.detail);
      }
      if (probes.some((p) => !p.ok) || probes.length === 0) {
        const failed = probes.filter((p) => !p.ok).map((p) => `${p.name} [${p.detail}]`);
        throw fail(
          'integrity',
          'probe_failed',
          `restored data did not reproduce the recorded baseline: ${failed.join(', ') || 'no probes recorded'}`,
        );
      }
    } catch (error) {
      add('restore', false, error instanceof Error ? error.message.slice(0, 200) : 'failed');
      await finishVerifier(verifier);
      const failedRoot = `${layout.root}.failed`;
      await removeTree(failedRoot);
      await rename(layout.root, failedRoot).catch(() => undefined);
      record.outcome = 'aborted';
      await ctx.state.saveOperation(record);
      throw error;
    }
    await finishVerifier(verifier);
    const finished = ctx.clock.now();
    const report: RestoreReport = {
      restore_id: restoreId,
      backup_id: manifest.backup_id,
      environment: ctx.environment,
      started_at: started.toISOString(),
      finished_at: finished.toISOString(),
      duration_seconds: Math.round((finished.getTime() - started.getTime()) / 1000),
      checks,
      passed: checks.every((c) => c.ok),
    };
    await writeJsonAtomic(join(layout.root, 'restore-report.json'), report);
    await removeTree(download);
    record.outcome = 'complete';
    await ctx.state.saveOperation(record);
    return report;
  });
}

async function finishVerifier(
  verifier: ReturnType<RestoreHarness['verificationRuntime']> | undefined,
): Promise<void> {
  if (verifier === undefined) {
    return;
  }
  for (const service of [...VERIFY_SERVICES].reverse()) {
    await verifier.runtime.stop(service, 60).catch(() => undefined);
  }
  await verifier.runtime.removeRuntime().catch(() => undefined);
}

/**
 * Dev cutover: swap a *passed* restore into the live data path with the previous state preserved. The live
 * stack must be stopped. A failure part-way renames everything back. Production cutover is a volume switch
 * owned by the cloud controller and is intentionally not implemented here.
 */
export async function cutover(ctx: Context, restoreId: string): Promise<{ previous: string }> {
  return withOperation(ctx, 'restore', { operationId: `${restoreId}-cutover` }, async (record) => {
    if (ctx.environment === 'prod') {
      throw fail(
        'precondition',
        'prod_cutover_unsupported',
        'production cutover is a reviewed volume switch',
      );
    }
    await refuseConcurrent(ctx, record.operation_id);
    const layout = restoreLayout(ctx, restoreId);
    const report = JSON.parse(
      await Bun.file(join(layout.root, 'restore-report.json'))
        .text()
        .catch(() => 'null'),
    ) as RestoreReport | null;
    if (report === null || !report.passed || report.environment !== ctx.environment) {
      throw fail(
        'precondition',
        'restore_not_verified',
        'cutover requires a passed restore report for this environment',
      );
    }
    const running = (await ctx.runtime.status()).filter((s) => s.state === 'running');
    if (running.length > 0) {
      throw fail('precondition', 'runtime_running', 'stop the stack before cutover');
    }
    const stamp = ctx.clock.now().toISOString().replace(/[:.]/g, '-');
    const previous = `prev-${stamp}`;
    const moves: [string, string][] = [
      [ctx.layout.data, join(ctx.layout.root, `data.${previous}`)],
      [ctx.layout.objects, join(ctx.layout.root, `objects.${previous}`)],
      [layout.data, ctx.layout.data],
      [layout.objects, ctx.layout.objects],
    ];
    const done: [string, string][] = [];
    try {
      for (const [from, to] of moves) {
        if (!(await exists(from)) && from === layout.objects) {
          await ensureDir(to);
          continue;
        }
        await rename(from, to);
        done.push([from, to]);
      }
    } catch (error) {
      for (const [from, to] of done.reverse()) {
        await rename(to, from).catch(() => undefined);
      }
      throw fail(
        'unexpected',
        'cutover_failed',
        `cutover rolled back: ${error instanceof Error ? error.message : ''}`,
      );
    }
    for (const role of DATA_ROLES) {
      await ensureDir(dataDir(ctx.layout, role));
    }
    record.outcome = 'complete';
    await ctx.state.saveOperation(record);
    await ctx.state.updateEnv({ runtime: 'stopped', clean_stop: true, frozen: null });
    return { previous };
  });
}
