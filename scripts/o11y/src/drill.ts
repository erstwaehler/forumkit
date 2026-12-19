/**
 * Backup/restore drill against the REAL local stack (containers) with generated synthetic data only.
 *
 *   just --justfile justfiles/o11y.just drill
 *
 * Uses a private data root (infrastructure/observability/.data/drill) and its own compose project/ports, writes
 * evidence to infrastructure/monitoring/evidence/. It never reads production data or credentials and never
 * contacts AWS: the archive store is the local filesystem adapter that simulates versioned S3.
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { DEV_PORTS, OBSERVABILITY_DIR, REPO_ROOT } from './config';
import { fail } from './errors';
import { manifestKey } from './manifest';
import { capture, down, status, up } from './ops';
import { captureBaseline, type ProbeConfig } from './probes';
import { restore } from './restore';
import {
  createHistoricalBlocks,
  createSilence,
  openMetricsBackfill,
  randomHex,
  SYNTHETIC_SERVICE,
  sendSyntheticLogs,
  sendSyntheticTrace,
  sendUnsafeSyntheticTrace,
} from './synthetic';
import { removeTree, systemClock, writeJsonAtomic } from './util';
import { wireDev } from './wiring';

const root = join(OBSERVABILITY_DIR, '.data', 'drill');
process.env['O11Y_DATA_DIR'] = root;

const evidence: Record<string, unknown> = {
  started_at: new Date().toISOString(),
  steps: [] as unknown[],
};
const steps = evidence['steps'] as { name: string; seconds: number; detail?: unknown }[];

async function timed<T>(name: string, work: () => Promise<T>): Promise<T> {
  const started = Date.now();
  process.stderr.write(`[drill] ${name} ...\n`);
  try {
    const result = await work();
    steps.push({ name, seconds: Math.round((Date.now() - started) / 100) / 10 });
    return result;
  } catch (error) {
    steps.push({
      name: `${name} (FAILED)`,
      seconds: Math.round((Date.now() - started) / 100) / 10,
    });
    throw error;
  }
}

async function until(
  label: string,
  check: () => Promise<boolean>,
  timeoutMs = 120_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) {
      return;
    }
    await systemClock.sleep(2000);
  }
  throw fail('timeout', 'drill_wait', `timed out waiting for ${label}`);
}

const traceVisible = (port: number, id: string) => async (): Promise<boolean> =>
  (await fetch(`http://127.0.0.1:${port}/api/traces/${id}`)).ok;

async function main(): Promise<void> {
  const { ctx, harness, engine } = await wireDev({ dataRoot: root });
  // Start from nothing: remove any containers left by a previous drill, then its scratch data.
  await ctx.runtime.removeRuntime().catch(() => undefined);
  await removeTree(root);
  const ports = DEV_PORTS;
  evidence['engine'] = engine;
  evidence['pins'] = ctx.pins;
  const { initDataDir } = await import('./ops');
  await initDataDir(ctx);
  const token = (await Bun.file(join(root, 'secrets/ingest-token')).text()).trim();
  const password = (await Bun.file(join(root, 'secrets/grafana-admin-password')).text()).trim();
  const ingest = { httpUrl: `http://127.0.0.1:${ports.otlpHttp}`, token };

  // 1. Historical Prometheus blocks (26h..4h ago), created offline with the pinned promtool.
  await timed('seed:prometheus-historical-blocks', async () => {
    const file = join(root, 'backfill.om');
    await Bun.write(file, openMetricsBackfill(new Date(), 26, 4));
    const pin = ctx.pins['prometheus'];
    if (pin === undefined) {
      throw fail('precondition', 'versions_incomplete', 'no Prometheus pin');
    }
    await createHistoricalBlocks({
      exec: ctx.exec,
      engine,
      image: pin.ref,
      openMetricsFile: file,
      outputDir: join(root, 'data/prometheus'),
    });
  });

  // 2. Start the stack and seed live telemetry through the authenticated Collector.
  await timed('up', () => up(ctx));
  const seedTraces = Array.from({ length: 3 }, () => randomHex(16));
  await timed('seed:telemetry', async () => {
    for (const id of seedTraces) {
      await sendSyntheticTrace(ingest, id, new Date());
    }
    await sendSyntheticLogs(ingest, new Date(), 40, 3 * 3600);
    await createSilence(`http://127.0.0.1:${ports.alertmanager}`, new Date());
    for (const id of seedTraces) {
      await until(`seed trace ${id.slice(0, 8)}`, traceVisible(ports.tempo, id));
    }
    // Let a few scrape intervals land in Prometheus' head/WAL so WAL-resident samples exist.
    await systemClock.sleep(75_000);
  });

  // 2b. Privacy: unsafe attributes must not survive the Collector.
  const unsafeId = randomHex(16);
  await timed('privacy:unsafe-attributes-stripped', async () => {
    await sendUnsafeSyntheticTrace(ingest, unsafeId, new Date());
    await until('unsafe trace', traceVisible(ports.tempo, unsafeId));
    const body = await (
      await fetch(`http://127.0.0.1:${ports.tempo}/api/traces/${unsafeId}`)
    ).text();
    const leaked = [
      'synthetic.person',
      'synthetic-participant',
      'Synthetic Person',
      'synthetic-not-a-token',
      'participant.id',
      'http.request.body',
    ].filter((needle) => body.includes(needle));
    evidence['privacy_leaked_markers'] = leaked;
    if (leaked.length > 0) {
      throw fail('integrity', 'privacy_leak', `unsafe markers reached Tempo: ${leaked.join(',')}`);
    }
  });

  // 2c. Ingestion boundary: unauthenticated and malformed input is rejected.
  await timed('ingestion:auth-and-malformed-rejected', async () => {
    const send = async (headers: Record<string, string>, body: string): Promise<number> =>
      (
        await fetch(`${ingest.httpUrl}/v1/traces`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body,
        })
      ).status;
    const results = {
      no_token: await send({}, '{}'),
      wrong_token: await send({ authorization: 'Bearer wrong' }, '{}'),
      malformed: await send({ authorization: `Bearer ${token}` }, '{not json'),
    };
    evidence['ingestion_rejections'] = results;
    if (results.no_token !== 401 || results.wrong_token !== 401 || results.malformed !== 400) {
      throw fail(
        'integrity',
        'ingestion_boundary',
        `unexpected ingestion statuses ${JSON.stringify(results)}`,
      );
    }
  });

  // 3. Backup with the drill hooks: a unique synthetic trace is submitted AFTER the lock is held and BEFORE
  //    intake closes; the baseline records every probe while only the Collector is stopped.
  const drillTrace = randomHex(16);
  const probeConfig: ProbeConfig = {
    ports,
    fetch: (url, init) => fetch(url, init),
    grafanaUser: 'forumkit-admin',
    grafanaPassword: password,
    promql: [
      'count_over_time(forumkit_synthetic_load[26h])',
      'max_over_time(forumkit_synthetic_load[26h])',
      'count_over_time(up{job="prometheus"}[10m])',
    ],
    lokiSelector: `{service_name="${SYNTHETIC_SERVICE}"}`,
    lokiWindowSeconds: 6 * 3600,
    traceIds: [...seedTraces, drillTrace],
    now: () => new Date(),
  };
  const hooked = {
    ...ctx,
    hooks: {
      beforeIntakeClose: async () => {
        await sendSyntheticTrace(ingest, drillTrace, new Date());
        await until('drill trace', traceVisible(ports.tempo, drillTrace));
      },
      captureBaseline: () => captureBaseline(probeConfig),
    },
  };
  const backupStarted = Date.now();
  const manifest = await timed('backup', () => capture(hooked, 'backup'));
  evidence['backup_seconds'] = Math.round((Date.now() - backupStarted) / 100) / 10;
  evidence['manifest'] = manifest;
  evidence['telemetry_gap_seconds_upper_bound'] = Math.round(
    (new Date(manifest.completed_at).getTime() -
      new Date(manifest.consistency.collector_stopped_at).getTime()) /
      1000,
  );
  await Bun.write(
    join(root, 'synthetic.json'),
    JSON.stringify({
      trace_ids: probeConfig.traceIds,
      promql: probeConfig.promql,
      loki_selector: probeConfig.lokiSelector,
    }),
  );

  // 4. Restore into separate scratch storage and an isolated stack; compare to the recorded baseline.
  const restoreStarted = Date.now();
  const report = await timed('restore:verify-isolated', () =>
    restore(ctx, harness, {
      manifestId: manifest.backup_id,
      expectedManifestSha256: manifest.manifest_sha256,
    }),
  );
  evidence['restore_seconds'] = Math.round((Date.now() - restoreStarted) / 100) / 10;
  evidence['restore_report'] = report;

  // 5. Negative drill on the real archive: a silently corrupted object must fail restore.
  await timed('negative:corrupt-object-refused', async () => {
    const asset = manifest.components.alertmanager.archive;
    await (ctx.archive as import('./store').LocalArchiveStore).corruptInPlace(
      asset.key,
      asset.version_id,
    );
    let refused = false;
    try {
      await restore(ctx, harness, { manifestId: manifest.backup_id });
    } catch (error) {
      refused = (error as { code?: string }).code === 'asset_checksum';
    }
    evidence['corrupt_object_refused'] = refused;
    if (!refused) {
      throw fail('integrity', 'drill_negative', 'corrupt archive object was not refused');
    }
  });

  // 6. Freeze: verified backup first, then the runtime is removed with data retained; up resumes from state.
  const freezeManifest = await timed('freeze', () => capture(hooked, 'freeze'));
  evidence['freeze_manifest_id'] = freezeManifest.backup_id;
  evidence['status_after_freeze'] = await status(ctx);
  await timed('up-after-freeze', () => up(ctx));
  await timed('down', () => down(ctx));
  evidence['status_after_down'] = await status(ctx);

  // 7. Sanitized manifest sample (synthetic data only) for the handover.
  const sampleDir = join(REPO_ROOT, 'infrastructure/monitoring/evidence');
  await mkdir(sampleDir, { recursive: true });
  await writeJsonAtomic(join(sampleDir, 'backup-manifest.sample.json'), manifest);
  evidence['finished_at'] = new Date().toISOString();
  evidence['manifest_key'] = manifestKey(ctx.archivePrefix, ctx.environment, manifest.backup_id);
  await writeJsonAtomic(join(sampleDir, 'drill-evidence.json'), evidence);
  process.stdout.write(
    `${JSON.stringify({ ok: true, steps, restore_passed: report.passed }, null, 2)}\n`,
  );
}

try {
  await main();
} catch (error) {
  evidence['failure'] = error instanceof Error ? error.message : String(error);
  evidence['finished_at'] = new Date().toISOString();
  const sampleDir = join(REPO_ROOT, 'infrastructure/monitoring/evidence');
  await mkdir(sampleDir, { recursive: true });
  await writeJsonAtomic(join(sampleDir, 'drill-evidence.failed.json'), evidence);
  process.stderr.write(`[drill] FAILED: ${evidence['failure']}\n`);
  process.exit(1);
}
