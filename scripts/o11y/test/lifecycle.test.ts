import { describe, expect, it } from 'bun:test';
import { O11yError } from '../src/errors';
import { manifestKey, parseManifest, sealManifest } from '../src/manifest';
import { capture, down, recover, status, up } from '../src/ops';
import { cutover, loadManifest, restore } from '../src/restore';
import { SERVICES } from '../src/runtime';
import { exists, readJson, treeInventory } from '../src/util';
import { FakeHarness, makeFixture, PINS } from './helpers';

async function expectKind(
  promise: Promise<unknown>,
  kind: string,
  code?: string,
): Promise<O11yError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(O11yError);
    const failure = error as O11yError;
    expect(failure.kind).toBe(kind as O11yError['kind']);
    if (code !== undefined) {
      expect(failure.code).toBe(code);
    }
    return failure;
  }
  throw new Error(`expected ${kind} failure`);
}

describe('backup', () => {
  it('quiesces in order, publishes a verified write-once manifest, and restarts the stack', async () => {
    const { ctx, runtime, clock } = await makeFixture();
    const manifest = await capture(ctx, 'backup');

    const stops = runtime.events.filter((e) => e.startsWith('stop:'));
    expect(stops[0]).toBe('stop:otel-collector');
    expect(stops[1]).toBe('stop:tempo');
    expect(runtime.events.indexOf('flush:loki')).toBeGreaterThan(
      runtime.events.indexOf('stop:otel-collector'),
    );
    // Tempo drain bound: max_trace_live (30s) + flush_check_period (5s) after the Collector stop.
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(35_000);
    expect(manifest.consistency.tempo_drain_seconds).toBe(35);
    expect(manifest.consistency.telemetry_gap.to).toBeNull();
    expect(manifest.completion.all_assets_verified).toBe(true);
    expect(manifest.components.prometheus.wal_files).toContain('wal/00000001');
    expect(manifest.components.tempo.wal_files).toContain('live-store/traces/wal-1');
    expect(manifest.components.collector.wal_files).toContain('exporter_otlp.db');
    expect(manifest.baseline.length).toBe(1);
    expect(runtime.removed).toBe(0);
    for (const name of SERVICES) {
      expect(runtime.states.get(name)).toBe('running');
    }
    const env = await ctx.state.loadEnv();
    expect(env.in_progress_operation).toBeNull();
    expect(env.last_backup?.backup_id).toBe(manifest.backup_id);
    expect(await ctx.lock.read()).toBeUndefined();
  });

  it('refuses a second manifest write for the same backup (immutability)', async () => {
    const { ctx, archive } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const key = manifestKey(ctx.archivePrefix, ctx.environment, manifest.backup_id);
    const again = archive.putBytes(key, new TextEncoder().encode('{}'), {
      sha256: 'x',
      metadata: {},
    });
    await expect(again).rejects.toThrow();
  });
});

describe('freeze', () => {
  it('removes the runtime only after the manifest is verified', async () => {
    const { ctx, runtime } = await makeFixture();
    const manifest = await capture(ctx, 'freeze');
    expect(manifest.kind).toBe('freeze');
    expect(runtime.removed).toBe(1);
    const env = await ctx.state.loadEnv();
    expect(env.runtime).toBe('frozen');
    expect(env.frozen?.backup_id).toBe(manifest.backup_id);
    // Data is retained: freeze never deletes state.
    expect((await treeInventory(`${ctx.layout.data}/prometheus`)).length).toBeGreaterThan(0);
  });

  it('partial upload: no manifest, services restored, runtime NOT removed', async () => {
    let uploads = 0;
    const { ctx, runtime, archive } = await makeFixture({
      faults: {
        beforeCommit: () => {
          uploads += 1;
          if (uploads === 3) {
            throw new Error('connection reset during upload');
          }
        },
      },
    });
    await expect(capture(ctx, 'freeze')).rejects.toThrow();
    expect(runtime.removed).toBe(0);
    expect(await archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    for (const name of SERVICES) {
      expect(runtime.states.get(name)).toBe('running');
    }
    const ops = await ctx.state.listOperations();
    expect(ops[0]?.outcome).toBe('aborted');
    expect((await ctx.state.loadEnv()).in_progress_operation).toBeNull();
    expect(await ctx.lock.read()).toBeUndefined();
  });

  it('corrupt archive object: verification fails closed, nothing is frozen', async () => {
    const { ctx, runtime, archive } = await makeFixture({
      faults: { corrupt: (key) => key.includes('prometheus.tar.gz') },
    });
    await expectKind(capture(ctx, 'freeze'), 'integrity', 'asset_checksum');
    expect(runtime.removed).toBe(0);
    expect(await archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    expect(runtime.states.get('otel-collector')).toBe('running');
  });

  it('unclean Tempo stop aborts and restores intake; no manifest', async () => {
    const { ctx, runtime, archive } = await makeFixture();
    runtime.stopOverrides.set('tempo', {
      clean: false,
      exitCode: 137,
      flushErrors: ['flush failed'],
    });
    await expectKind(capture(ctx, 'freeze'), 'integrity', 'tempo_unclean_stop');
    expect(runtime.removed).toBe(0);
    expect(await archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    expect(runtime.states.get('otel-collector')).toBe('running');
  });

  it('records cancelled Tempo block completions as deferred (data stays in the archived WAL) without aborting', async () => {
    const { ctx, runtime } = await makeFixture();
    runtime.stopOverrides.set('tempo', {
      deferred: ['failed to complete block: context canceled'],
    });
    const manifest = await capture(ctx, 'freeze');
    expect(manifest.consistency.tempo_deferred_block_completions).toBe(1);
    expect(manifest.components.tempo.wal_files).toContain('live-store/traces/wal-1');
  });

  it('failed recovery keeps intake closed and the lock held (recovery_required)', async () => {
    const { ctx, runtime } = await makeFixture();
    runtime.stopOverrides.set('tempo', { clean: false, exitCode: 137 });
    runtime.failUp.add('otel-collector');
    const error = await expectKind(capture(ctx, 'freeze'), 'recoveryRequired', 'recovery_required');
    expect(error.exitCode).toBe(7);
    expect((await ctx.lock.read())?.operation_id).toBeDefined();
    const env = await ctx.state.loadEnv();
    expect(env.in_progress_operation).not.toBeNull();
    // While incomplete, other mutations are refused.
    await expectKind(up(ctx), 'lock', 'lock_held');
    await expectKind(down(ctx), 'lock', 'lock_held');
  });

  it('refuses to archive stopped data without a verified clean stop', async () => {
    const { ctx } = await makeFixture({ initial: 'stopped' });
    await expectKind(capture(ctx, 'freeze'), 'precondition', 'stopped_state_untrusted');
  });

  it('a stale (fenced) execution cannot continue after another takes over', async () => {
    const { ctx, runtime, state } = await makeFixture();
    runtime.stopOverrides.set('tempo', { clean: false });
    runtime.failUp.add('otel-collector');
    await expectKind(capture(ctx, 'freeze'), 'recoveryRequired');
    const stale = await ctx.lock.read();
    const op = (await state.listOperations())[0];
    expect(stale).toBeDefined();
    // The owning process is dead (pid probe says so) so a replacement may fence it.
    const replacement = { ...ctx, executionId: crypto.randomUUID() };
    runtime.failUp.clear();
    const handle = await replacement.lock.takeover(op?.operation_id ?? '', replacement.executionId);
    expect(handle.fencingGeneration).toBeGreaterThan(stale?.fencing_generation ?? 0);
    await expectKind(
      ctx.lock.assertOwned({
        operationId: op?.operation_id ?? '',
        executionId: ctx.executionId,
        fencingGeneration: stale?.fencing_generation ?? 0,
      }),
      'lock',
      'fenced',
    );
  });

  it('takeover is refused while the previous writer may still be alive', async () => {
    const { ctx, runtime } = await makeFixture({ pidAlive: () => true });
    runtime.stopOverrides.set('tempo', { clean: false });
    runtime.failUp.add('otel-collector');
    await expectKind(capture(ctx, 'freeze'), 'recoveryRequired');
    await expectKind(recover(ctx, {}), 'lock', 'writer_not_fenced');
  });

  it('recover fences the prior controller, restores services and releases the lock', async () => {
    const { ctx, runtime } = await makeFixture();
    runtime.stopOverrides.set('tempo', { clean: false });
    runtime.failUp.add('otel-collector');
    await expectKind(capture(ctx, 'freeze'), 'recoveryRequired');
    runtime.failUp.clear();
    const result = await recover(ctx, {});
    expect(result.result).toBe('restored');
    expect(await ctx.lock.read()).toBeUndefined();
    expect((await ctx.state.loadEnv()).in_progress_operation).toBeNull();
    for (const name of SERVICES) {
      expect(runtime.states.get(name)).toBe('running');
    }
  });

  it('resume with a restarted writer creates no manifest and recovers', async () => {
    const { ctx, runtime, archive, state } = await makeFixture();
    // Interrupt after the collector and tempo stopped by failing the services_stopped phase on first run.
    runtime.stopOverrides.set('grafana', { clean: false });
    runtime.failUp.add('grafana');
    await expectKind(capture(ctx, 'freeze'), 'recoveryRequired');
    const op = (await state.listOperations())[0];
    // A writer comes back before resume.
    runtime.failUp.clear();
    runtime.states.set('prometheus', 'running');
    const replacement = { ...ctx, executionId: crypto.randomUUID() };
    await expect(
      capture(replacement, 'freeze', { operationId: op?.operation_id ?? '', resume: true }),
    ).rejects.toThrow();
    expect(await archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    expect(runtime.removed).toBe(0);
  });
});

describe('down and up', () => {
  it('down retains data and removes only the runtime; up refuses a foreign environment', async () => {
    const { ctx, runtime, root } = await makeFixture();
    await down(ctx);
    expect(runtime.removed).toBe(1);
    expect((await treeInventory(`${root}/data/prometheus`)).length).toBeGreaterThan(0);
    expect((await ctx.state.loadEnv()).clean_stop).toBe(true);

    const prod = { ...ctx, environment: 'prod' as const };
    await expectKind(up(prod), 'precondition', 'wrong_environment');
    // Existing state is untouched by the refused call.
    expect(await exists(`${root}/data/prometheus/wal/00000001`)).toBe(true);
  });

  it('up starts from existing state without overwriting it and does not touch secrets', async () => {
    const { ctx, runtime, root } = await makeFixture({ initial: 'stopped' });
    await Bun.write(`${root}/secrets/ingest-token`, 'keep-me');
    await up(ctx);
    expect(await Bun.file(`${root}/secrets/ingest-token`).text()).toBe('keep-me');
    expect(await Bun.file(`${root}/data/prometheus/wal/00000001`).text()).toBe('wal-segment');
    expect(runtime.events.at(-1)).toBe('up:otel-collector');
  });

  it('down failure restores the previous running state', async () => {
    const { ctx, runtime } = await makeFixture();
    runtime.stopOverrides.set('tempo', { clean: false });
    await expect(down(ctx)).rejects.toThrow();
    expect(runtime.removed).toBe(0);
    for (const name of SERVICES) {
      expect(runtime.states.get(name)).toBe('running');
    }
  });
});

describe('restore', () => {
  it('restores a verified manifest into a separate tree, WAL-aware, and passes probes', async () => {
    const { ctx, root } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const harness = new FakeHarness();
    const report = await restore(ctx, harness, {
      manifestId: manifest.backup_id,
      restoreId: 'rs-test',
    });
    expect(report.passed).toBe(true);
    expect(report.checks.some((c) => c.name === 'archive:prometheus' && c.ok)).toBe(true);
    expect(await Bun.file(`${root}/restore/rs-test/data/prometheus/wal/00000001`).text()).toBe(
      'wal-segment',
    );
    expect(await Bun.file(`${root}/restore/rs-test/objects/loki/chunks/a`).text()).toBe(
      'loki-chunk-a',
    );
    // Live state untouched.
    expect(await Bun.file(`${root}/data/prometheus/wal/00000001`).text()).toBe('wal-segment');
    const stored = await readJson<{ passed: boolean }>(
      `${root}/restore/rs-test/restore-report.json`,
    );
    expect(stored?.passed).toBe(true);
  });

  it('refuses a corrupt manifest', async () => {
    const { ctx, archive } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const key = manifestKey(ctx.archivePrefix, ctx.environment, manifest.backup_id);
    const head = await archive.head(key);
    const bytes = new TextDecoder().decode(await archive.getBytes(key, head?.versionId ?? ''));
    await archive.overwriteInPlace(
      key,
      head?.versionId ?? '',
      new TextEncoder().encode(bytes.replace('"dev"', '"prd"')),
    );
    await expectKind(
      restore(ctx, new FakeHarness(), { manifestId: manifest.backup_id }),
      'integrity',
      'manifest_digest',
    );
  });

  it('refuses a truncated manifest as corrupt JSON', async () => {
    const { ctx, archive } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const key = manifestKey(ctx.archivePrefix, ctx.environment, manifest.backup_id);
    const head = await archive.head(key);
    await archive.overwriteInPlace(
      key,
      head?.versionId ?? '',
      new TextEncoder().encode('{"manifest_version"'),
    );
    await expectKind(
      restore(ctx, new FakeHarness(), { manifestId: manifest.backup_id }),
      'integrity',
      'manifest_corrupt',
    );
  });

  it('refuses a corrupt archive object before extracting anything', async () => {
    const { ctx, archive, root } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const asset = manifest.components.loki.archive;
    await archive.corruptInPlace(asset.key, asset.version_id);
    await expectKind(
      restore(ctx, new FakeHarness(), { manifestId: manifest.backup_id, restoreId: 'rs-bad' }),
      'integrity',
      'asset_checksum',
    );
    expect(await exists(`${root}/restore/rs-bad/data/loki`)).toBe(false);
    expect(await Bun.file(`${root}/data/loki/wal/segment`).text()).toBe('loki-wal');
  });

  it('refuses a manifest from a different environment', async () => {
    const { ctx, archive } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const { manifest_sha256: _digest, ...body } = manifest;
    const foreign = sealManifest({ ...body, environment: 'prod', backup_id: 'bk-prod-1' });
    const key = manifestKey(ctx.archivePrefix, ctx.environment, 'bk-prod-1');
    await archive.putBytes(key, new TextEncoder().encode(JSON.stringify(foreign)), {
      sha256: 'x',
      metadata: {},
    });
    await expectKind(
      restore(ctx, new FakeHarness(), { manifestId: 'bk-prod-1' }),
      'precondition',
      'wrong_environment',
    );
  });

  it('refuses incompatible component versions', async () => {
    const { ctx } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const upgraded = {
      ...ctx,
      pins: { ...PINS, tempo: { ref: 'example/tempo:2', digest: 'sha256:other', version: '2' } },
    };
    await expectKind(
      restore(upgraded, new FakeHarness(), { manifestId: manifest.backup_id }),
      'integrity',
      'version_incompatible',
    );
  });

  it('refuses a pinned digest mismatch', async () => {
    const { ctx } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    await expectKind(
      restore(ctx, new FakeHarness(), {
        manifestId: manifest.backup_id,
        expectedManifestSha256: 'deadbeef',
      }),
      'integrity',
      'manifest_pin_mismatch',
    );
  });

  it('a failed probe fails the restore and leaves live state and archive untouched', async () => {
    const { ctx, root } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const harness = new FakeHarness();
    harness.probesOk = false;
    await expectKind(
      restore(ctx, harness, { manifestId: manifest.backup_id, restoreId: 'rs-probe' }),
      'integrity',
      'probe_failed',
    );
    expect(await exists(`${root}/restore/rs-probe.failed`)).toBe(true);
    expect(await Bun.file(`${root}/data/prometheus/wal/00000001`).text()).toBe('wal-segment');
    // The verification stack is torn down even on failure.
    expect(harness.runtime.removed).toBeGreaterThan(0);
  });

  it('missing explicit manifest id is not guessed', async () => {
    const { ctx } = await makeFixture();
    await capture(ctx, 'backup');
    await expectKind(loadManifest(ctx, 'bk-does-not-exist'), 'integrity', 'manifest_missing');
  });

  it('cutover swaps a passed restore in and preserves the previous state; unverified restores are refused', async () => {
    const { ctx, runtime, root } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    await restore(ctx, new FakeHarness(), { manifestId: manifest.backup_id, restoreId: 'rs-cut' });
    await expectKind(cutover(ctx, 'rs-cut'), 'precondition', 'runtime_running');
    await down(ctx);
    expect(runtime.removed).toBeGreaterThan(0);
    await Bun.write(`${root}/data/prometheus/wal/00000001`, 'changed-after-backup');
    const { previous } = await cutover(ctx, 'rs-cut');
    expect(await Bun.file(`${root}/data/prometheus/wal/00000001`).text()).toBe('wal-segment');
    expect(await Bun.file(`${root}/data.${previous}/prometheus/wal/00000001`).text()).toBe(
      'changed-after-backup',
    );
    await expectKind(cutover(ctx, 'rs-missing'), 'precondition', 'restore_not_verified');
  });
});

describe('manifest parsing', () => {
  it('rejects manifests without a completion marker', async () => {
    const { ctx } = await makeFixture();
    const manifest = await capture(ctx, 'backup');
    const { manifest_sha256: _d, completion: _c, ...rest } = manifest;
    expect(() => parseManifest(JSON.stringify(rest))).toThrow();
  });
});

describe('status', () => {
  it('is read-only and works while a mutation holds the lock', async () => {
    const { ctx, runtime } = await makeFixture();
    runtime.stopOverrides.set('tempo', { clean: false });
    runtime.failUp.add('otel-collector');
    await expect(capture(ctx, 'freeze')).rejects.toThrow();
    const report = await status(ctx);
    expect(report.lock).not.toBeNull();
    expect(report.in_progress_operation).not.toBeNull();
  });
});
