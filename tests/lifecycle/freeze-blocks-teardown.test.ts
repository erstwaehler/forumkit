/**
 * FK-003D cross-component lifecycle test (offline, synthetic, no AWS, no containers started).
 *
 * Proves, through the real code on both sides of `forumkit-lifecycle/v1`, that an observability freeze failure
 * prevents application teardown:
 *
 *   FK-003A runTransition (real)  ->  real controllerFreezeArgs + localTransport + interpretControllerResult
 *     ->  FK-003C scripts/o11y/controller (real executable, isolated O11Y_DATA_DIR)
 *       ->  NestedOwnerLock -> CloudOperationLock (real, v1 syntax)
 *         ->  FK-003A operation-lock command code (real, over a directory store via file-store-cli.ts)
 *
 * Only EC2/Tofu/S3 control-plane effects are FK-003A's in-memory fakes. The lock record that Cloud writes to its
 * (fake) control bucket is mirrored into the directory store the controller's lock CLI reads, the way the host reads
 * `locks/<env>.json` from the real bucket.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Effect, Result } from 'effect';
import { localTransport } from '../../scripts/cloud/src/adapters/o11y';
import { controllerFreezeArgs } from '../../scripts/cloud/src/contract';
import type { ControlRecord } from '../../scripts/cloud/src/control';
import type { Journal } from '../../scripts/cloud/src/journal';
import type { LockRecord } from '../../scripts/cloud/src/lock';
import type { O11yController } from '../../scripts/cloud/src/ports';
import { harness, run } from '../../scripts/cloud/src/testing/fakes';
import { runRecover, runTransition } from '../../scripts/cloud/src/transition';

const REPO = join(import.meta.dir, '..', '..');
const CONTROLLER = join(REPO, 'scripts', 'o11y', 'controller');
const LOCK_SHIM = join(REPO, 'scripts', 'o11y', 'test', 'fixtures', 'real-operation-lock.ts');

type World = {
  readonly h: ReturnType<typeof harness>;
  readonly cleanup: () => void;
  readonly lockLog: string;
  readonly applies: () => { root: string; vars: Record<string, unknown> }[];
};

function world(options: { mirrorLock: boolean }): World {
  const root = mkdtempSync(join(tmpdir(), 'fk-003d-lifecycle-'));
  const store = join(root, 'control-store');
  const data = join(root, 'o11y-data');
  const lockLog = join(root, 'lock.log');
  mkdirSync(store, { recursive: true });
  mkdirSync(data, { recursive: true });
  const lockCommand = join(root, 'operation-lock');
  writeFileSync(
    lockCommand,
    `#!/usr/bin/env bash\nexport FAKE_LOCK_STORE='${store}' FAKE_LOCK_LOG='${lockLog}'\nexec bun '${LOCK_SHIM}' "$@"\n`,
    { mode: 0o755 },
  );

  const h = harness('dev');
  if (options.mirrorLock) {
    const put = h.store.put.bind(h.store);
    h.store.put = (key, body, condition) =>
      put(key, body, condition).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (key.startsWith('locks/')) {
              mkdirSync(dirname(join(store, key)), { recursive: true });
              writeFileSync(join(store, key), body);
            }
          }),
        ),
      );
  }

  // The controller process inherits this environment: isolated data root, the real Cloud lock CLI code, synthetic
  // host identity. Nothing points at AWS.
  const saved = { data: process.env['O11Y_DATA_DIR'], lock: process.env['O11Y_LOCK_COMMAND'] };
  process.env['O11Y_DATA_DIR'] = data;
  process.env['O11Y_LOCK_COMMAND'] = lockCommand;
  const cleanup = () => {
    for (const [name, value] of [
      ['O11Y_DATA_DIR', saved.data],
      ['O11Y_LOCK_COMMAND', saved.lock],
    ] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  };
  const transport = localTransport(CONTROLLER);
  const fake = h.o11y;
  const realFreeze: O11yController = {
    inspect: () => fake.inspect(),
    verifyManifest: () => fake.verifyManifest(),
    freeze: (environment, owner) =>
      Effect.suspend(() => {
        fake.freezes.push({
          operation_id: owner.operation_id,
          fencing_generation: owner.fencing_generation,
        });
        return transport(
          'freeze',
          controllerFreezeArgs(environment, owner),
          { instanceId: 'i-0123456789abcdef0', volumeIds: ['vol-0123456789abcdef0'] },
          { timeoutSeconds: 120 },
        );
      }).pipe(
        Effect.flatMap(() => Effect.die('a freeze of a stopped synthetic stack cannot succeed')),
      ),
  };
  h.deps = (
    (original) => (overrides) =>
      original({ o11y: realFreeze, ...overrides })
  )(h.deps.bind(h));
  return {
    h,
    cleanup,
    lockLog,
    applies: () => h.tofu.applied as { root: string; vars: Record<string, unknown> }[],
  };
}

async function converge(w: World, target: 'slim') {
  w.h.approveEveryDigestInThisTest = true;
  const result = await run(runTransition(w.h.deps(), { target, kind: 'transition' }));
  w.h.approveEveryDigestInThisTest = false;
  if (Result.isFailure(result)) throw new Error(result.failure.message);
}

function expectNoTeardown(w: World, before: number) {
  const after = w.applies().slice(before);
  expect(after.some((a) => a.root === 'app-runtime' && a.vars['mode'] === 'dead')).toBe(false);
  expect(after.some((a) => a.root === 'o11y-runtime')).toBe(false);
  expect(w.h.tofu.vars('app-runtime')['mode']).toBe('slim');
  expect(w.h.tofu.vars('app-runtime')['ingress_enabled']).toBe(true);
  expect(w.h.store.json<ControlRecord>('environment-control/dev.json')?.desired_mode).toBe('slim');
  expect(w.h.tofu.has('app-persistent', 'module.database.aws_rds_cluster.this')).toBe(true);
}

describe('FK-003A transition -> FK-003C controller (real code, forumkit-lifecycle/v1)', () => {
  test('a refused freeze (exit 3) rolls back to the previous mode and never removes runtime', async () => {
    const w = world({ mirrorLock: true });
    try {
      await converge(w, 'slim');
      w.h.o11y.running();
      const before = w.applies().length;
      w.h.approveEveryDigestInThisTest = true;
      const result = await run(runTransition(w.h.deps(), { target: 'dead', kind: 'transition' }));
      expect(Result.isFailure(result) && result.failure.code).toBe('o11y-rejected');
      // The controller really ran and verified the Cloud handle through A's lock CLI before refusing.
      expect(readFileSync(w.lockLog, 'utf8').split('\n')).toContain('assert');
      const journal = w.h.store.json<Journal>('operations/dev/op-2/journal.json');
      expect(journal?.outcome).toBe('rolled_back');
      expect(journal?.rollback_pending).toBe(false);
      expectNoTeardown(w, before);
      expect(w.h.store.json<LockRecord>('locks/dev.json')?.state).toBe('released');
    } finally {
      w.cleanup();
    }
  }, 120_000);

  test('a controller that cannot prove the Cloud handle (exit 4) stops before any side effect; recovery restores intake', async () => {
    const w = world({ mirrorLock: false });
    try {
      await converge(w, 'slim');
      w.h.o11y.running();
      const before = w.applies().length;
      w.h.approveEveryDigestInThisTest = true;
      const result = await run(runTransition(w.h.deps(), { target: 'dead', kind: 'transition' }));
      expect(Result.isFailure(result) && result.failure.code).toBe('fenced');
      // The controller checked the handle once and did nothing else (no heartbeat, no phase).
      expect(readFileSync(w.lockLog, 'utf8').split('\n')).toEqual(['assert', '']);
      const after = w.applies().slice(before);
      expect(after.some((a) => a.root === 'app-runtime' && a.vars['mode'] === 'dead')).toBe(false);
      expect(after.some((a) => a.root === 'o11y-runtime')).toBe(false);
      expect(w.h.tofu.has('app-persistent', 'module.database.aws_rds_cluster.this')).toBe(true);
      // FK-003D finding: Cloud treats the host's `fenced` as "another owner" and stops without rolling back, although
      // Cloud still holds the lock. Intake stays closed and the operation stays in progress until an operator recovers.
      expect(w.h.tofu.vars('app-runtime')['ingress_enabled']).toBe(false);
      expect(w.h.store.json<LockRecord>('locks/dev.json')?.state).toBe('held');
      expect(w.h.store.json<Journal>('operations/dev/op-2/journal.json')?.outcome).toBe(
        'in_progress',
      );
      // The documented recovery path (cloud-recover with an attested fence) rolls back and reopens intake.
      w.h.clock.advance(3700);
      const recovered = await run(
        runRecover(w.h.deps(), {
          fence: {
            priorExecutionId: 'exec-2',
            confirmPriorTerminated: true,
            reason: 'FK-003D synthetic: controller reported fenced',
          },
        }),
      );
      expect(Result.isSuccess(recovered) && recovered.success.outcome).toBe('rolled_back');
      expectNoTeardown(w, before);
    } finally {
      w.cleanup();
    }
  }, 120_000);
});
