import { describe, expect, test } from 'bun:test';
import { Effect, Result } from 'effect';
import { productionApprovals } from './approval';
import type { ControlRecord } from './control';
import type { Journal } from './journal';
import type { LockRecord } from './lock';
import { harness, run } from './testing/fakes';
import { runRecover, runTransition } from './transition';
import { fail } from './types';

function control(h: ReturnType<typeof harness>, env = 'dev') {
  return h.store.json<ControlRecord>(`environment-control/${env}.json`);
}

function lock(h: ReturnType<typeof harness>, env = 'dev') {
  return h.store.json<LockRecord>(`locks/${env}.json`);
}

function journal(h: ReturnType<typeof harness>, op: string, env = 'dev') {
  const j = h.store.json<Journal>(`operations/${env}/${op}/journal.json`);
  if (!j) throw new Error(`no journal ${op}`);
  return j;
}

async function converge(h: ReturnType<typeof harness>, target: 'dead' | 'slim' | 'live') {
  h.approveEveryDigestInThisTest = true;
  const result = await run(runTransition(h.deps(), { target, kind: 'transition' }));
  h.approveEveryDigestInThisTest = false;
  if (Result.isFailure(result)) throw new Error(result.failure.message);
  expect(result.success.outcome).toBe('complete');
  return result.success;
}

describe('approval and planning', () => {
  test('plans before any mutation and pauses without approval', async () => {
    const h = harness();
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isSuccess(result) && result.success.outcome).toBe('paused');
    expect(h.tofu.applied).toHaveLength(0);
    expect(control(h)).toBeNull();
    expect(lock(h)?.state).toBe('paused');
    const j = journal(h, 'op-1');
    expect(j.mutated).toBe(false);
    expect(j.stages.find((s) => s.name === 'database')?.status).toBe('planned');
  });

  test('applies only the exact approved digest, then resumes the same operation', async () => {
    const h = harness();
    await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    let guard = 0;
    for (;;) {
      const j = journal(h, 'op-1');
      const pending = j.stages.find((s) => s.status === 'planned');
      if (j.outcome !== 'paused' || !pending?.digest) break;
      h.approved.push(pending.digest);
      const resumed = await run(
        runTransition(h.deps(), { target: 'slim', kind: 'transition', resumeOperationId: 'op-1' }),
      );
      expect(Result.isSuccess(resumed)).toBe(true);
      guard += 1;
      expect(guard).toBeLessThan(10);
    }
    expect(journal(h, 'op-1').outcome).toBe('complete');
    expect(control(h)?.desired_mode).toBe('slim');
    expect(lock(h)?.state).toBe('released');
  });

  test('a digest from a different plan never satisfies approval', async () => {
    const h = harness();
    h.approved.push('0'.repeat(64));
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isSuccess(result) && result.success.outcome).toBe('paused');
    expect(h.tofu.applied).toHaveLength(0);
  });

  test('a tampered saved plan is not applied; it is re-planned and needs a new approval', async () => {
    const h = harness();
    await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    const stage = journal(h, 'op-1').stages.find((s) => s.status === 'planned');
    if (!stage?.plan_key || !stage.digest) throw new Error('expected a planned stage');
    h.approved.push(stage.digest);
    const stored = h.store.objects.get(stage.plan_key);
    if (!stored) throw new Error('missing stored plan');
    h.store.objects.set(stage.plan_key, {
      ...stored,
      body: stored.body.replace('"n":', '"tampered":1,"n":'),
    });
    const resumed = await run(
      runTransition(h.deps(), { target: 'slim', kind: 'transition', resumeOperationId: 'op-1' }),
    );
    expect(Result.isSuccess(resumed) && resumed.success.outcome).toBe('paused');
    expect(h.tofu.applied).toHaveLength(0);
    const replanned = journal(h, 'op-1').stages.find((s) => s.name === stage.name);
    expect(replanned?.digest).not.toBe(stage.digest);
  });

  test('production fails closed without a protected approval record', async () => {
    const h = harness('prod');
    const deps = h.deps();
    const approvals = productionApprovals({ store: h.store, aws: h.aws, config: deps.config });
    const result = await run(
      runTransition({ ...deps, approvals }, { target: 'slim', kind: 'transition' }),
    );
    expect(Result.isSuccess(result) && result.success.outcome).toBe('paused');
    expect(h.tofu.applied).toHaveLength(0);
    expect(control(h, 'prod')).toBeNull();
  });

  test('production rejects an approval record not written by the approver role', async () => {
    const h = harness('prod');
    const deps = h.deps();
    const approvals = productionApprovals({ store: h.store, aws: h.aws, config: deps.config });
    await run(runTransition({ ...deps, approvals }, { target: 'slim', kind: 'transition' }));
    const stage = journal(h, 'op-1', 'prod').stages.find((s) => s.status === 'planned');
    if (!stage?.digest) throw new Error('expected a planned stage');
    await Effect.runPromise(
      h.store.put(
        `approvals/prod/op-1/${stage.digest}.json`,
        JSON.stringify({
          schema: 1,
          environment: 'prod',
          operation_id: 'op-1',
          digest: stage.digest,
          approver: 'arn:aws:sts::222222222222:assumed-role/forumkit-prod-apply/self',
          approved_at: '2026-12-17T10:00:00Z',
          ticket: 'CHG-1',
        }),
        { ifNoneMatch: '*' },
      ),
    );
    const resumed = await run(
      runTransition(
        { ...h.deps(), approvals },
        { target: 'slim', kind: 'transition', resumeOperationId: 'op-1' },
      ),
    );
    expect(Result.isFailure(resumed) && resumed.failure.code).toBe('approval-invalid');
    expect(h.tofu.applied).toHaveLength(0);
  });
});

describe('account, region, role, and source guards', () => {
  test('rejects the wrong account before any write', async () => {
    const h = harness();
    h.aws.identity = { account: '999999999999', arn: 'arn:aws:sts::999999999999:assumed-role/x/y' };
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('wrong-account');
    expect(h.store.writes).toBe(0);
  });

  test('rejects cross-environment roles', async () => {
    const h = harness('prod');
    h.aws.identity = {
      account: '222222222222',
      arn: 'arn:aws:sts::222222222222:assumed-role/forumkit-dev-apply/s',
    };
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('wrong-role');
    expect(h.store.writes).toBe(0);
  });

  test('production requires the production apply role', async () => {
    const h = harness('prod');
    h.aws.identity = {
      account: '222222222222',
      arn: 'arn:aws:sts::222222222222:assumed-role/Operator/someone',
    };
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('wrong-role');
  });

  test('rejects a dirty working tree', async () => {
    const h = harness();
    const result = await run(
      runTransition(h.deps({ source: { commit: 'b'.repeat(40), clean: false } }), {
        target: 'slim',
        kind: 'transition',
      }),
    );
    expect(Result.isFailure(result) && result.failure.code).toBe('dirty-source');
  });

  test('never applies a plan that violates policy, and rolls back cleanly', async () => {
    const h = harness();
    h.approveEveryDigestInThisTest = true;
    let poisoned = 0;
    h.tofu.extraChanges = (root) =>
      root === 'app-runtime' && poisoned++ === 0
        ? [
            {
              address: 'aws_vpc_security_group_ingress_rule.bad',
              type: 'aws_vpc_security_group_ingress_rule',
              change: {
                actions: ['create'],
                before: null,
                after: {
                  cidr_ipv4: '0.0.0.0/0',
                  from_port: 5432,
                  to_port: 5432,
                  ip_protocol: 'tcp',
                },
              },
            },
          ]
        : [];
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('policy-violation');
    expect(
      h.tofu.applied.filter((a) => a.root === 'app-runtime' && a.vars['mode'] === 'slim'),
    ).toHaveLength(0);
    expect(journal(h, 'op-1').outcome).toBe('rolled_back');
    expect(lock(h)?.state).toBe('released');
  });

  test('a policy violation that also blocks rollback keeps the lock and requires recovery', async () => {
    const h = harness();
    h.approveEveryDigestInThisTest = true;
    h.tofu.extraChanges = (root) =>
      root === 'app-runtime'
        ? [
            {
              address: 'aws_iam_access_key.k',
              type: 'aws_iam_access_key',
              change: { actions: ['create'], before: null, after: {} },
            },
          ]
        : [];
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('policy-violation');
    expect(journal(h, 'op-1').outcome).toBe('recovery_required');
    expect(lock(h)?.state).toBe('held');
  });
});

describe('mode transitions', () => {
  test('scale-up creates capacity and passes health before opening ingress', async () => {
    const h = harness();
    await converge(h, 'slim');
    const runtime = h.tofu.applied.filter((a) => a.root === 'app-runtime');
    expect(runtime.map((a) => a.vars['ingress_enabled'])).toEqual([false, true]);
    expect(h.tofu.has('app-runtime', 'module.application.aws_ecs_service.traefik')).toBe(true);
    expect(control(h)?.desired_mode).toBe('slim');
  });

  test('duplicate execution creates nothing and needs no approval', async () => {
    const h = harness();
    await converge(h, 'live');
    const created = h.tofu.created;
    const applies = h.tofu.applied.length;
    const again = await run(runTransition(h.deps(), { target: 'live', kind: 'transition' }));
    expect(Result.isSuccess(again) && again.success.outcome).toBe('complete');
    expect(h.tofu.created).toBe(created);
    expect(h.tofu.applied.length).toBe(applies);
  });

  test('dead stops intake, drains, freezes observability, then removes runtime and keeps persistent state', async () => {
    const h = harness();
    await converge(h, 'live');
    h.o11y.running();
    await converge(h, 'dead');
    const order = h.tofu.applied
      .slice(-4)
      .map((a) => `${a.root}:${a.vars['mode'] ?? a.vars['host_state'] ?? a.vars['aurora_warm']}`);
    expect(order).toEqual([
      'app-persistent:false',
      'app-runtime:live',
      'o11y-runtime:stopped',
      'app-runtime:dead',
    ]);
    expect(h.o11y.freezes).toHaveLength(1);
    expect(h.o11y.observation.host).toBe('stopped');
    expect(h.tofu.has('app-persistent', 'module.database.aws_rds_cluster.this')).toBe(true);
    expect(h.tofu.has('app-runtime', 'module.capacity.aws_autoscaling_group')).toBe(false);
    expect(h.tofu.has('app-runtime', 'module.application.aws_lb')).toBe(false);
    expect(h.tofu.has('app-runtime', 'module.egress.aws_nat_gateway')).toBe(false);
    const j = journal(h, 'op-2');
    expect(j.o11y?.decision).toBe('freeze');
    expect(j.completed_steps).toContain('verify-dead');
  });

  test('a never-used development observability stack is skipped with a recorded no-data decision', async () => {
    const h = harness();
    await converge(h, 'slim');
    await converge(h, 'dead');
    expect(journal(h, 'op-2').o11y?.decision).toBe('skip-no-data');
    expect(h.o11y.freezes).toHaveLength(0);
  });

  test('a completed standalone freeze matching the stopped host is adopted', async () => {
    const h = harness();
    await converge(h, 'slim');
    h.o11y.observation = {
      ...h.o11y.observation,
      host: 'stopped',
      instanceId: 'i-o11y',
      volumeIds: ['vol-o11y'],
      dataVolumeState: 'initialized',
      telemetryObjects: 10,
      manifests: [
        {
          id: 'm-1',
          operationId: 'o11y-7',
          instanceId: 'i-o11y',
          volumeIds: ['vol-o11y'],
          complete: true,
          verified: true,
        },
      ],
    };
    await converge(h, 'dead');
    expect(journal(h, 'op-2').o11y?.decision).toBe('adopt');
    expect(h.o11y.freezes).toHaveLength(0);
  });

  test('a data-bearing stopped host without a matching freeze is rejected before draining', async () => {
    const h = harness();
    await converge(h, 'slim');
    const applies = h.tofu.applied.length;
    h.o11y.observation = {
      ...h.o11y.observation,
      host: 'stopped',
      instanceId: 'i-o11y',
      volumeIds: ['vol-o11y'],
      dataVolumeState: 'initialized',
      telemetryObjects: 10,
      manifests: [],
    };
    h.approveEveryDigestInThisTest = true;
    const result = await run(runTransition(h.deps(), { target: 'dead', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('o11y-rejected');
    expect(h.tofu.applied.length).toBe(applies);
    expect(control(h)?.desired_mode).toBe('slim');
    expect(lock(h)?.state).toBe('released');
  });

  test('an observability freeze failure prevents teardown and rolls back to the previous mode', async () => {
    const h = harness();
    await converge(h, 'slim');
    h.o11y.running();
    h.o11y.freezeError = fail('o11y-failed', 'Tempo drain did not finish');
    h.approveEveryDigestInThisTest = true;
    const result = await run(runTransition(h.deps(), { target: 'dead', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('o11y-failed');
    const j = journal(h, 'op-2');
    expect(j.outcome).toBe('rolled_back');
    expect(j.rollback_pending).toBe(false);
    expect(j.failure?.code).toBe('o11y-failed');
    expect(h.tofu.applied.some((a) => a.root === 'app-runtime' && a.vars['mode'] === 'dead')).toBe(
      false,
    );
    expect(h.tofu.vars('app-runtime')['mode']).toBe('slim');
    expect(h.tofu.vars('app-runtime')['ingress_enabled']).toBe(true);
    expect(control(h)?.desired_mode).toBe('slim');
    expect(lock(h)?.state).toBe('released');
  });

  test('FK-003C recovery_required (exit 7) keeps the lock and does not roll back', async () => {
    const h = harness();
    await converge(h, 'slim');
    h.o11y.running();
    h.o11y.freezeError = fail(
      'o11y-recovery-required',
      'restart after failed freeze did not complete',
    );
    h.approveEveryDigestInThisTest = true;
    const applies = h.tofu.applied.length;
    const result = await run(runTransition(h.deps(), { target: 'dead', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('o11y-recovery-required');
    const j = journal(h, 'op-2');
    expect(j.outcome).toBe('recovery_required');
    expect(j.rollback_pending).toBe(false);
    // Only the forward steps before the freeze were applied; nothing after it.
    expect(h.tofu.applied.slice(applies).some((a) => a.root === 'o11y-runtime')).toBe(false);
    expect(lock(h)?.state).toBe('held');
  });

  test('a health failure after scale-up rolls back to dead and verifies the dead invariant', async () => {
    const h = harness();
    h.aws.unhealthy = true;
    h.approveEveryDigestInThisTest = true;
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('health-failed');
    const j = journal(h, 'op-1');
    expect(j.outcome).toBe('rolled_back');
    expect(j.completed_steps).toContain('rb-verify-dead');
    expect(h.tofu.vars('app-runtime')['mode']).toBe('dead');
    expect(control(h)?.desired_mode).toBe('dead');
  });

  test('a drain timeout stops safely and restores intake', async () => {
    const h = harness();
    await converge(h, 'live');
    h.aws.queueInFlight = 3;
    h.approveEveryDigestInThisTest = true;
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('drain-timeout');
    expect(h.tofu.vars('app-runtime')['mode']).toBe('live');
    expect(h.tofu.vars('app-runtime')['ingress_enabled']).toBe(true);
    expect(journal(h, 'op-2').outcome).toBe('rolled_back');
  });

  test('cloud-destroy reconciles runtime to dead without touching persistent roots', async () => {
    const h = harness();
    await converge(h, 'live');
    const persistentApplies = h.tofu.applied.filter((a) => a.root === 'app-persistent').length;
    h.approveEveryDigestInThisTest = true;
    const result = await run(runTransition(h.deps(), { target: 'dead', kind: 'destroy' }));
    expect(Result.isSuccess(result) && result.success.outcome).toBe('complete');
    expect(h.tofu.applied.filter((a) => a.root === 'app-persistent').length).toBe(
      persistentApplies,
    );
    expect(h.tofu.has('app-persistent', 'module.database.aws_rds_cluster.this')).toBe(true);
    expect(h.tofu.vars('app-runtime')['mode']).toBe('dead');
  });
});

describe('interruption, fencing, and recovery', () => {
  async function interruptDuringCapacity(h: ReturnType<typeof harness>) {
    h.approveEveryDigestInThisTest = true;
    let interrupted = false;
    h.tofu.failApply = (root, vars) => {
      if (
        !interrupted &&
        root === 'app-runtime' &&
        vars['mode'] === 'slim' &&
        vars['ingress_enabled'] === false
      ) {
        interrupted = true;
        return fail('interrupted', 'controller process killed');
      }
      return null;
    };
    const result = await run(runTransition(h.deps(), { target: 'slim', kind: 'transition' }));
    expect(Result.isFailure(result) && result.failure.code).toBe('interrupted');
    h.tofu.failApply = null;
  }

  test('an interrupted execution keeps the lock; nothing can take it over implicitly', async () => {
    const h = harness();
    await interruptDuringCapacity(h);
    expect(lock(h)?.state).toBe('held');
    expect(journal(h, 'op-1').phase).toBe('apply:capacity');
    h.clock.advance(7200);
    const other = await run(runTransition(h.deps(), { target: 'live', kind: 'transition' }));
    expect(Result.isFailure(other) && other.failure.code).toBe('lock-held');
    const resumeWithoutFence = await run(
      runTransition(h.deps(), { target: 'slim', kind: 'transition', resumeOperationId: 'op-1' }),
    );
    expect(Result.isFailure(resumeWithoutFence) && resumeWithoutFence.failure.code).toBe(
      'lock-held-by-prior-execution',
    );
  });

  test('fencing requires an expired lease, expired credentials, and an attestation', async () => {
    const h = harness();
    await interruptDuringCapacity(h);
    const attempt = (confirm: boolean) =>
      run(
        runTransition(h.deps(), {
          target: 'slim',
          kind: 'transition',
          resumeOperationId: 'op-1',
          fence: {
            priorExecutionId: 'exec-1',
            confirmPriorTerminated: confirm,
            reason: 'CI runner was cancelled',
          },
        }),
      );
    h.clock.advance(300);
    const tooSoon = await attempt(true);
    expect(Result.isFailure(tooSoon) && tooSoon.failure.code).toBe('stale-lock-unproven');
    h.clock.advance(3600);
    const noAttestation = await attempt(false);
    expect(Result.isFailure(noAttestation) && noAttestation.failure.code).toBe(
      'stale-lock-unproven',
    );
    h.store.objects.set('dev/eu-central-1/app-runtime/terraform.tfstate.tflock', {
      body: '{}',
      etag: '"x"',
    });
    const tofuLocked = await attempt(true);
    expect(Result.isFailure(tofuLocked) && tofuLocked.failure.code).toBe('stale-lock-unproven');
  });

  test('a fenced replacement resumes forward from the journal without duplicating resources', async () => {
    const reference = harness();
    await converge(reference, 'slim');

    const h = harness();
    await interruptDuringCapacity(h);
    h.clock.advance(3700);
    h.approveEveryDigestInThisTest = true;
    const resumed = await run(
      runTransition(h.deps(), {
        target: 'slim',
        kind: 'transition',
        resumeOperationId: 'op-1',
        fence: {
          priorExecutionId: 'exec-1',
          confirmPriorTerminated: true,
          reason: 'CI runner was cancelled',
        },
      }),
    );
    expect(Result.isSuccess(resumed) && resumed.success.outcome).toBe('complete');
    expect(h.tofu.created).toBe(reference.tofu.created);
    expect(lock(h)?.fencing_generation).toBe(2);
    expect([...h.store.objects.keys()].some((k) => k.startsWith('audit/dev/'))).toBe(true);
  });

  test('the fenced execution can no longer write', async () => {
    const h = harness();
    await interruptDuringCapacity(h);
    h.clock.advance(3700);
    h.approveEveryDigestInThisTest = true;
    await run(
      runTransition(h.deps(), {
        target: 'slim',
        kind: 'transition',
        resumeOperationId: 'op-1',
        fence: {
          priorExecutionId: 'exec-1',
          confirmPriorTerminated: true,
          reason: 'CI runner was cancelled',
        },
      }),
    );
    const { assertOwner } = await import('./lock');
    const stale = await run(
      assertOwner(h.deps(), 'dev', {
        operation_id: 'op-1',
        execution_id: 'exec-1',
        fencing_generation: 1,
      }),
    );
    expect(Result.isFailure(stale) && stale.failure.code).toBe('fenced');
  });

  test('cloud-recover records rollback intent first and only rolls back', async () => {
    const h = harness();
    await interruptDuringCapacity(h);
    h.clock.advance(3700);
    h.approveEveryDigestInThisTest = true;
    const recovered = await run(
      runRecover(h.deps(), {
        fence: {
          priorExecutionId: 'exec-1',
          confirmPriorTerminated: true,
          reason: 'controller host lost power',
        },
      }),
    );
    expect(Result.isSuccess(recovered) && recovered.success.outcome).toBe('rolled_back');
    const j = journal(h, 'op-1');
    expect(j.events.some((e) => e.phase === 'rollback:intent')).toBe(true);
    expect(j.rollback_target).toBe('dead');
    expect(h.tofu.vars('app-runtime')['mode']).toBe('dead');
    expect(control(h)?.desired_mode).toBe('dead');
    // A forward resume of a rolled-back operation does nothing.
    const forward = await run(
      runTransition(h.deps(), { target: 'slim', kind: 'transition', resumeOperationId: 'op-1' }),
    );
    expect(Result.isSuccess(forward) && forward.success.outcome).toBe('rolled_back');
  });
});
