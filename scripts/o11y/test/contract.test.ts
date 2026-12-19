import { describe, expect, it, setDefaultTimeout } from 'bun:test';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { freeze, inspect, verifyManifest } from '../src/controller';
import { O11yError } from '../src/errors';
import { capture, up } from '../src/ops';
import { SERVICES } from '../src/runtime';
import {
  CloudOperationLock,
  type FenceRequest,
  fromOwnerHandleJson,
  type LockHandle,
  NestedOwnerLock,
} from '../src/state';
import { readJson, systemExec } from '../src/util';
import { type Fixture, makeFixture } from './helpers';

const FIXTURE = join(import.meta.dir, 'fixtures', 'real-operation-lock.ts');
const REPO = join(import.meta.dir, '..', '..', '..');

// Every lock call starts A's real CLI code in two nested Bun processes, so a single case can take several seconds.
setDefaultTimeout(60_000);

async function expectKind(promise: Promise<unknown>, kind: string, code?: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(O11yError);
    expect((error as O11yError).kind).toBe(kind as O11yError['kind']);
    if (code !== undefined) {
      expect((error as O11yError).code).toBe(code);
    }
    return;
  }
  throw new Error(`expected ${kind} failure`);
}

type Cloud = {
  readonly lock: CloudOperationLock;
  readonly command: string;
  readonly stateFile: string;
  readonly logFile: string;
  steal(): Promise<void>;
  calls(): Promise<string[]>;
  record(): Promise<Record<string, unknown> | null>;
};

/** FK-003A's real lock CLI code (over a directory store) behind the real adapter and a real subprocess. */
async function makeCloud(root: string, fence?: FenceRequest, extraEnv = ''): Promise<Cloud> {
  const store = join(root, 'cloud-store');
  const stateFile = join(store, 'locks', 'dev.json');
  const logFile = join(root, 'cloud-lock.log');
  const command = join(root, 'operation-lock');
  await writeFile(
    command,
    `#!/usr/bin/env bash\nexport FAKE_LOCK_STORE='${store}' FAKE_LOCK_LOG='${logFile}' ${extraEnv}\nexec bun '${FIXTURE}' "$@"\n`,
  );
  await chmod(command, 0o755);
  const lock = new CloudOperationLock(systemExec, 'dev', command, fence);
  return {
    lock,
    command,
    stateFile,
    logFile,
    async steal() {
      await systemExec([command, 'steal', 'dev']);
    },
    async calls() {
      const text = await Bun.file(logFile)
        .text()
        .catch(() => '');
      return text.split('\n').filter((line) => line !== '');
    },
    async record() {
      return (await readJson<Record<string, unknown>>(stateFile)) ?? null;
    },
  };
}

function withLock(fixture: Fixture, cloud: Cloud): Fixture['ctx'] {
  return { ...fixture.ctx, lock: cloud.lock };
}

describe('cloud lock adapter (FK-003A operation-lock contract)', () => {
  it('acquires, asserts, releases, and the fencing generation only ever increases', async () => {
    const { root } = await makeFixture();
    const cloud = await makeCloud(root);
    const first = await cloud.lock.acquire('op-1', 'exec-a');
    expect(first.operationId).toBe('op-1');
    expect(first.fencingGeneration).toBe(1);
    await cloud.lock.assertOwned(first);
    expect((await cloud.lock.read())?.operation_id).toBe('op-1');
    await cloud.lock.release(first);
    expect(await cloud.lock.read()).toBeUndefined();
    const second = await cloud.lock.acquire('op-2', 'exec-b');
    expect(second.fencingGeneration).toBe(2);
    // The released handle is dead.
    await expectKind(cloud.lock.assertOwned(first), 'lock', 'fenced');
  });

  it('refuses a second operation while the lock is held', async () => {
    const { root } = await makeFixture();
    const cloud = await makeCloud(root);
    await cloud.lock.acquire('op-1', 'exec-a');
    await expectKind(cloud.lock.acquire('op-2', 'exec-b'), 'lock', 'lock_held');
  });

  it('never takes over a held lock without the operator-supplied proof', async () => {
    const { root } = await makeFixture();
    const cloud = await makeCloud(root);
    await cloud.lock.acquire('op-1', 'exec-a');
    await expectKind(cloud.lock.takeover('op-1', 'exec-b'), 'lock', 'writer_not_fenced');
  });

  it('takes over through the audited fence when proof is supplied, with a higher generation', async () => {
    const { root } = await makeFixture();
    const probe = await makeCloud(root);
    const prior = await probe.lock.acquire('op-1', 'exec-a');
    const cloud = await makeCloud(root, {
      priorExecutionId: prior.executionId,
      confirmPriorTerminated: true,
      reason: 'CI run cancelled and credentials expired',
    });
    const taken = await cloud.lock.takeover('op-1', 'exec-b');
    expect(taken.fencingGeneration).toBe(prior.fencingGeneration + 1);
    expect(taken.executionId).not.toBe(prior.executionId);
    // The previous writer is fenced out.
    await expectKind(cloud.lock.assertOwned(prior), 'lock', 'fenced');
    await cloud.lock.assertOwned(taken);
  });

  it('fence proof that names the wrong execution, omits the attestation, or is rejected by A fails closed', async () => {
    const { root } = await makeFixture();
    const probe = await makeCloud(root);
    const prior = await probe.lock.acquire('op-1', 'exec-a');
    const wrong = await makeCloud(root, {
      priorExecutionId: 'someone-else',
      confirmPriorTerminated: true,
      reason: 'CI run cancelled and credentials expired',
    });
    await expectKind(wrong.lock.takeover('op-1', 'exec-b'), 'lock', 'writer_not_fenced');
    const unattested = await makeCloud(root, {
      priorExecutionId: prior.executionId,
      confirmPriorTerminated: false,
      reason: 'CI run cancelled and credentials expired',
    });
    await expectKind(unattested.lock.takeover('op-1', 'exec-b'), 'lock', 'writer_not_fenced');
    const refused = await makeCloud(
      root,
      {
        priorExecutionId: prior.executionId,
        confirmPriorTerminated: true,
        reason: 'CI run cancelled and credentials expired',
      },
      'FAKE_LOCK_FENCE_REFUSE=1',
    );
    await expectKind(refused.lock.takeover('op-1', 'exec-b'), 'lock', 'writer_not_fenced');
    // Nothing above changed the lock.
    expect((await refused.record())?.['execution_id']).toBe(prior.executionId);
  });

  it('does not adopt a lock that belongs to a different operation after a fence', async () => {
    const { root } = await makeFixture();
    const probe = await makeCloud(root);
    const prior = await probe.lock.acquire('op-other', 'exec-a');
    const cloud = await makeCloud(root, {
      priorExecutionId: prior.executionId,
      confirmPriorTerminated: true,
      reason: 'CI run cancelled and credentials expired',
    });
    await expectKind(cloud.lock.takeover('op-mine', 'exec-b'), 'lock', 'lock_held');
  });

  it('fails closed when the lock command is unavailable', async () => {
    const lock = new CloudOperationLock(systemExec, 'dev', '/nonexistent/operation-lock');
    await expectKind(lock.acquire('op-1', 'exec-a'), 'lock', 'cloud_lock_unavailable');
    await expectKind(
      lock.assertOwned({ operationId: 'op-1', executionId: 'e', fencingGeneration: 1 }),
      'lock',
      'cloud_lock_unavailable',
    );
  });

  it('owner handles are validated, not trusted', () => {
    expect(() => fromOwnerHandleJson({ operation_id: 'a' })).toThrow();
    expect(() =>
      fromOwnerHandleJson({ operation_id: 'a', execution_id: 'b', fencing_generation: 0 }),
    ).toThrow();
    expect(
      fromOwnerHandleJson({ operation_id: 'a', execution_id: 'b', fencing_generation: 3 }),
    ).toEqual({ operationId: 'a', executionId: 'b', fencingGeneration: 3 });
  });
});

describe('per-phase fencing', () => {
  it('asserts ownership before every journaled phase of a backup', async () => {
    const fixture = await makeFixture();
    const cloud = await makeCloud(fixture.root);
    const ctx = withLock(fixture, cloud);
    await capture(ctx, 'backup');
    const calls = await cloud.calls();
    const phases = Object.keys((await ctx.state.listOperations())[0]?.phases ?? {});
    expect(phases.length).toBeGreaterThanOrEqual(8);
    // One assert (plus heartbeat) per phase, and the lock is released at the end.
    expect(calls.filter((c) => c === 'assert').length).toBeGreaterThanOrEqual(phases.length);
    expect(calls.at(-1)).toBe('release');
    expect(await cloud.lock.read()).toBeUndefined();
  });

  it('a fenced execution stops before its next side effect: no stops, restarts, manifest, or release', async () => {
    const fixture = await makeFixture();
    const cloud = await makeCloud(fixture.root);
    const ctx = {
      ...withLock(fixture, cloud),
      hooks: {
        // Runs inside the `baseline` phase: another controller fences this execution here.
        captureBaseline: async () => {
          await cloud.steal();
          return [];
        },
      },
    };
    const error = await capture(ctx, 'freeze').then(
      () => undefined,
      (e: unknown) => e as O11yError,
    );
    expect(error?.kind).toBe('lock');
    expect(error?.code).toBe('fenced');
    expect(error?.exitCode).toBe(4);
    const events = fixture.runtime.events;
    // The Collector stop happened before the fence; nothing after it did.
    expect(events).toContain('stop:otel-collector');
    expect(events).not.toContain('stop:tempo');
    expect(events.some((e) => e.startsWith('up:'))).toBe(false);
    expect(fixture.runtime.removed).toBe(0);
    expect(await fixture.archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
    // The new owner still holds the lock; the fenced process did not release or rewrite it.
    const record = await cloud.record();
    expect(record?.['state']).toBe('held');
    expect(record?.['fencing_generation']).toBe(2);
    expect((await cloud.calls()).filter((c) => c === 'release')).toHaveLength(0);
  });
});

describe('nested freeze (FK-003A dead transition)', () => {
  async function parentHandle(fixture: Fixture): Promise<{
    cloud: Cloud;
    ctx: Fixture['ctx'];
    owner: LockHandle;
  }> {
    const cloud = await makeCloud(fixture.root);
    const owner = await cloud.lock.acquire('cloud-op-1', 'cloud-cli');
    return { cloud, ctx: withLock(fixture, cloud), owner };
  }

  it('freezes under the parent handle without acquiring, releasing or advancing the parent lock', async () => {
    const fixture = await makeFixture();
    const { cloud, ctx, owner } = await parentHandle(fixture);
    const manifest = await freeze(ctx, owner);

    expect(Object.keys(manifest).sort()).toEqual(
      ['complete', 'id', 'instanceId', 'operationId', 'verified', 'volumeIds'].sort(),
    );
    expect(manifest.complete).toBe(true);
    expect(manifest.verified).toBe(true);
    expect(fixture.runtime.removed).toBe(1);
    const calls = await cloud.calls();
    expect(calls.filter((c) => c === 'acquire')).toHaveLength(1); // only the parent's own acquire
    expect(calls).not.toContain('release');
    expect(calls).not.toContain('fence');
    // Parent still owns the lock at the same generation, so A can continue its transition.
    const record = await cloud.record();
    expect(record?.['state']).toBe('held');
    expect(record?.['fencing_generation']).toBe(owner.fencingGeneration);
    await cloud.lock.assertOwned(owner);
    // The child journal records its parent.
    const child = (await ctx.state.listOperations()).find((o) => o.kind === 'freeze');
    expect(child?.parent?.operation_id).toBe('cloud-op-1');
    expect(child?.operation_id).toBe('freeze-cloud-op-1');
  });

  it('is idempotent: a repeated freeze for the same Cloud operation returns the same manifest', async () => {
    const fixture = await makeFixture();
    const { ctx, owner } = await parentHandle(fixture);
    const first = await freeze(ctx, owner);
    const eventsAfterFirst = [...fixture.runtime.events];
    const second = await freeze(ctx, owner);
    expect(second).toEqual(first);
    expect(fixture.runtime.events).toEqual(eventsAfterFirst);
  });

  it('refuses a stale or forged handle before any side effect', async () => {
    const fixture = await makeFixture();
    const { ctx, owner } = await parentHandle(fixture);
    await expectKind(
      freeze(ctx, { ...owner, fencingGeneration: owner.fencingGeneration + 1 }),
      'lock',
      'fenced',
    );
    await expectKind(freeze(ctx, { ...owner, executionId: 'forged' }), 'lock', 'fenced');
    expect(fixture.runtime.events).toEqual([]);
    expect(await fixture.archive.list('forumkit-o11y/dev/manifests/')).toEqual([]);
  });

  it('a failed freeze rolls back the runtime and leaves the parent lock with the parent', async () => {
    let uploads = 0;
    const fixture = await makeFixture({
      faults: {
        beforeCommit: () => {
          uploads += 1;
          if (uploads === 3) {
            throw new Error('connection reset during upload');
          }
        },
      },
    });
    const { cloud, ctx, owner } = await parentHandle(fixture);
    await expect(freeze(ctx, owner)).rejects.toThrow();
    for (const name of SERVICES) {
      expect(fixture.runtime.states.get(name)).toBe('running');
    }
    expect(fixture.runtime.removed).toBe(0);
    expect((await cloud.calls()).filter((c) => c === 'release')).toHaveLength(0);
    await cloud.lock.assertOwned(owner);
    const child = (await ctx.state.listOperations()).find((o) => o.kind === 'freeze');
    expect(child?.outcome).toBe('rolled_back');
    // A retry under the same Cloud operation starts a fresh attempt and succeeds.
    uploads = 99;
    const retried = await freeze(ctx, owner);
    expect(retried.complete).toBe(true);
    const ids = (await ctx.state.listOperations())
      .filter((o) => o.kind === 'freeze')
      .map((o) => o.operation_id);
    expect(ids.sort()).toEqual(['freeze-cloud-op-1', 'freeze-cloud-op-1.a2']);
  });

  it('records the host identity supplied by the caller in the manifest', async () => {
    const fixture = await makeFixture();
    const { ctx, owner } = await parentHandle(fixture);
    const withHost = {
      ...ctx,
      host: { instanceId: 'i-0abc', volumes: [{ id: 'vol-0def', role: 'data' }] },
    };
    const manifest = await freeze(withHost, owner);
    expect(manifest.instanceId).toBe('i-0abc');
    expect(manifest.volumeIds).toEqual(['vol-0def']);
  });

  it('NestedOwnerLock can verify but never acquire, take over, or release', async () => {
    const fixture = await makeFixture();
    const { cloud, owner } = await parentHandle(fixture);
    const nested = new NestedOwnerLock(cloud.lock);
    await nested.assertOwned(owner);
    expect(() => nested.acquire()).toThrow();
    expect(() => nested.takeover()).toThrow();
    expect(() => nested.release()).toThrow();
  });
});

describe('inspect (FK-003A O11yObservation)', () => {
  it('has exactly the fields FK-003A reads', async () => {
    const fixture = await makeFixture();
    const observation = await inspect(fixture.ctx);
    expect(Object.keys(observation).sort()).toEqual(
      [
        'dataVolumeState',
        'host',
        'inProgressFreeze',
        'instanceId',
        'manifests',
        'startedSinceLatestManifest',
        'telemetryObjects',
        'volumeIds',
      ].sort(),
    );
    expect(observation.host).toBe('running');
    expect(observation.dataVolumeState).toBe('initialized');
    expect(observation.telemetryObjects).toBeGreaterThan(0);
    expect(observation.inProgressFreeze).toBeNull();
  });

  it('reports a frozen host as stopped with a complete, verified, un-started manifest', async () => {
    const fixture = await makeFixture();
    const cloud = await makeCloud(fixture.root);
    const owner = await cloud.lock.acquire('cloud-op-1', 'cloud-cli');
    const ctx = withLock(fixture, cloud);
    const manifest = await freeze(ctx, owner);
    const observation = await inspect(ctx);
    expect(observation.host).toBe('stopped');
    expect(observation.startedSinceLatestManifest).toBe(false);
    expect(observation.manifests).toEqual([manifest]);
    expect(observation.inProgressFreeze).toBeNull();

    // While the parent owns the lock, no other mutation can start the stack.
    await expectKind(up(ctx), 'lock', 'lock_held');
    await cloud.lock.release(owner);
    // Starting the stack again means the frozen manifest can no longer be adopted as-is.
    await up(ctx);
    expect((await inspect(ctx)).startedSinceLatestManifest).toBe(true);
  });

  it('reports an unfinished freeze with its parent operation', async () => {
    const fixture = await makeFixture();
    fixture.runtime.stopOverrides.set('tempo', { clean: false, exitCode: 137 });
    fixture.runtime.failUp.add('otel-collector');
    const cloud = await makeCloud(fixture.root);
    const owner = await cloud.lock.acquire('cloud-op-1', 'cloud-cli');
    const ctx = withLock(fixture, cloud);
    await expectKind(freeze(ctx, owner), 'recoveryRequired', 'recovery_required');
    const observation = await inspect(ctx);
    expect(observation.inProgressFreeze).toEqual({
      operationId: 'freeze-cloud-op-1',
      parentOperationId: 'cloud-op-1',
    });
  });

  it('never reports an unreadable or foreign manifest as complete or verified', async () => {
    const fixture = await makeFixture();
    await capture(fixture.ctx, 'backup');
    const [key] = await fixture.archive.list('forumkit-o11y/dev/manifests/');
    expect(key).toBeDefined();
    const stored = await fixture.archive.head(key as string);
    const bytes = await fixture.archive.getBytes(key as string, stored?.versionId ?? '');
    const broken = `${new TextDecoder().decode(bytes).slice(0, -20)}`;
    await fixture.archive.putBytes(
      'forumkit-o11y/dev/manifests/bk-broken.json',
      new TextEncoder().encode(broken),
      { sha256: 'x', metadata: {} },
    );
    const observation = await inspect(fixture.ctx);
    const unreadable = observation.manifests.find((m) => m.id === 'bk-broken');
    expect(unreadable).toEqual({
      id: 'bk-broken',
      operationId: '',
      instanceId: '',
      volumeIds: [],
      complete: false,
      verified: false,
    });
  });
});

describe('verify-manifest', () => {
  it('verifies a good manifest and rejects one whose archive object was corrupted', async () => {
    const good = await makeFixture();
    const manifest = await capture(good.ctx, 'backup');
    expect(await verifyManifest(good.ctx, manifest.backup_id)).toEqual({
      verified: true,
      reason: 'ok',
    });

    const bad = await makeFixture({
      faults: { corrupt: (key) => key.includes('prometheus.tar.gz') },
    });
    // A silently corrupted object is caught while the backup is still being verified.
    await expect(capture(bad.ctx, 'backup')).rejects.toThrow();
  });

  it('rejects an unknown manifest id as unverified evidence, not as a guess', async () => {
    const fixture = await makeFixture();
    expect(await verifyManifest(fixture.ctx, 'bk-does-not-exist')).toEqual({
      verified: false,
      reason: 'manifest_missing',
    });
  });
});

describe('controller executable', () => {
  const controller = join(REPO, 'scripts/o11y/controller');

  it('prod is not executable in FK-003C: exit 3, nothing on stdout, a JSON error on stderr', async () => {
    const result = await systemExec([controller, 'inspect', '--env', 'prod', '--json']);
    expect(result.code).toBe(3);
    expect(result.stdout).toBe('');
    expect(JSON.parse(result.stderr.trim().split('\n').pop() ?? '')).toMatchObject({
      error: 'prod_execution_pending',
      kind: 'precondition',
    });
  });

  it('rejects bad usage with exit 2', async () => {
    expect((await systemExec([controller, 'inspect'])).code).toBe(2);
    expect((await systemExec([controller, 'nope', '--env', 'dev'])).code).toBe(2);
    expect(
      (await systemExec([controller, 'freeze', '--env', 'dev', '--operation-id', 'x'])).code,
    ).toBe(2);
  });
});
