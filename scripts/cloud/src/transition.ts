import { Effect, Result } from 'effect';
import { type EnvironmentConfig, jobsFor, rootVariables } from './config';
import { getControl, setControl } from './control';
import {
  createJournal,
  type Journal,
  type JournalHandle,
  type O11yRecord,
  type OperationKind,
  readJournal,
  type StageRecord,
  updateJournal,
} from './journal';
import { acquire, assertOwner, fence, heartbeat, pause, readLock, release } from './lock';
import { decideForDead } from './o11y';
import { type BoundPlan, planStage, verifyBinding } from './plan';
import type {
  Approvals,
  AwsRead,
  Clock,
  Inventory,
  Logger,
  O11yController,
  ObjectStore,
  SourceInfo,
  Tofu,
} from './ports';
import {
  CloudError,
  type Environment,
  fail,
  type HostState,
  type Mode,
  type OwnerHandle,
  REGION,
  type Root,
} from './types';

export interface Deps {
  readonly config: EnvironmentConfig;
  readonly store: ObjectStore;
  readonly tofu: Tofu;
  readonly aws: AwsRead;
  readonly o11y: O11yController;
  readonly approvals: Approvals;
  readonly clock: Clock;
  readonly log: Logger;
  readonly source: SourceInfo;
  readonly ids: { operation(): string; execution(): string };
  readonly owner: string;
  readonly drain: { readonly timeoutMs: number; readonly pollMs: number };
  readonly planDirectory: string;
}

export interface TransitionRequest {
  readonly target: Mode;
  readonly kind: OperationKind;
  readonly resumeOperationId?: string;
  readonly fence?: {
    readonly priorExecutionId: string;
    readonly confirmPriorTerminated: boolean;
    readonly reason: string;
  };
}

export interface RunResult {
  readonly operationId: string;
  readonly outcome: Journal['outcome'];
  readonly message: string;
}

interface Ctx {
  readonly deps: Deps;
  readonly env: Environment;
  owner: OwnerHandle;
  handle: JournalHandle;
}

// ---------------------------------------------------------------- Preflight

/** Read-only checks before any lock or write. */
export function preflight(deps: Deps): Effect.Effect<void, CloudError> {
  return Effect.gen(function* () {
    if (deps.config.region !== REGION)
      return yield* Effect.fail(fail('wrong-region', `Only ${REGION} is allowed.`));
    const identity = yield* deps.aws.callerIdentity();
    if (identity.account !== deps.config.accountId) {
      return yield* Effect.fail(
        fail(
          'wrong-account',
          `Credentials belong to a different account than the ${deps.config.environment} allow-list.`,
        ),
      );
    }
    const otherEnv = deps.config.environment === 'dev' ? 'prod' : 'dev';
    if (identity.arn.includes(`/forumkit-${otherEnv}-`)) {
      return yield* Effect.fail(
        fail('wrong-role', `A ${otherEnv} role cannot change ${deps.config.environment}.`),
      );
    }
    if (deps.config.requiresProtectedApproval) {
      const roleName = deps.config.roles.apply.split('/').pop();
      if (
        !identity.arn.startsWith(`arn:aws:sts::${deps.config.accountId}:assumed-role/${roleName}/`)
      ) {
        return yield* Effect.fail(
          fail(
            'wrong-role',
            'Production writes must run as the short-lived production apply role.',
          ),
        );
      }
    }
    if (!deps.source.clean) {
      return yield* Effect.fail(
        fail(
          'dirty-source',
          'The working tree has uncommitted changes. Plans must be bound to a committed revision.',
        ),
      );
    }
  });
}

// ---------------------------------------------------------------- Helpers

function note(
  ctx: Ctx,
  phase: string,
  update: (j: Journal) => Journal = (j) => j,
  message?: string,
) {
  return Effect.gen(function* () {
    ctx.handle = yield* updateJournal(
      ctx.deps,
      ctx.handle,
      (j) => ({ ...update(j), phase }),
      message,
    );
  });
}

function guard(ctx: Ctx) {
  return Effect.gen(function* () {
    yield* assertOwner(ctx.deps, ctx.env, ctx.owner);
    yield* heartbeat(ctx.deps, ctx.env, ctx.owner);
  });
}

function stepDone(ctx: Ctx, step: string): boolean {
  return ctx.handle.journal.completed_steps.includes(step);
}

function markStep(ctx: Ctx, step: string, message?: string) {
  return note(ctx, step, (j) => ({ ...j, completed_steps: [...j.completed_steps, step] }), message);
}

function stageRecord(ctx: Ctx, name: string): StageRecord | undefined {
  return ctx.handle.journal.stages.find((s) => s.name === name);
}

function putStage(ctx: Ctx, record: StageRecord, phase: string, message?: string) {
  return note(
    ctx,
    phase,
    (j) => ({ ...j, stages: [...j.stages.filter((s) => s.name !== record.name), record] }),
    message,
  );
}

/** Desired mode is written after the first plan is approved, before the first mutation. */
function ensureDesired(ctx: Ctx, mode: Mode, step: string) {
  return Effect.gen(function* () {
    if (stepDone(ctx, step)) return;
    yield* guard(ctx);
    const control = yield* getControl(ctx.deps.store, ctx.env);
    if (
      control.record.desired_mode !== mode ||
      control.record.operation_id !== ctx.owner.operation_id
    ) {
      yield* setControl(ctx.deps, ctx.env, mode, ctx.owner.operation_id, {
        etag: control.etag,
        generation: control.record.generation,
      });
    }
    ctx.handle = yield* updateJournal(
      ctx.deps,
      ctx.handle,
      (j) => ({ ...j, phase: step, mutated: true, completed_steps: [...j.completed_steps, step] }),
      `desired mode set to ${mode}`,
    );
  });
}

/** Before each forward removal: still moving forward and still the desired target. */
function assertForward(ctx: Ctx) {
  return Effect.gen(function* () {
    const fresh = yield* readJournal(ctx.deps.store, ctx.env, ctx.owner.operation_id);
    const control = yield* getControl(ctx.deps.store, ctx.env);
    if (
      !fresh ||
      fresh.journal.rollback_pending ||
      control.record.desired_mode !== ctx.handle.journal.target_mode
    ) {
      return yield* Effect.fail(
        fail(
          'rollback-only',
          'Forward progress is no longer authorized (rollback pending or desired mode changed).',
        ),
      );
    }
  });
}

/**
 * Plan -> policy -> approval -> desired mode (first time) -> verify binding -> apply.
 * Idempotent: applied or unchanged stages are skipped on resume, and an
 * empty plan never applies or asks for approval.
 */
function tofuStage(
  ctx: Ctx,
  request: {
    name: string;
    root: Root;
    variables: Record<string, unknown>;
    mode: Mode | null;
    direction: 'forward' | 'rollback';
    desiredMode: Mode;
    desiredStep: string;
  },
) {
  return Effect.gen(function* () {
    const existing = stageRecord(ctx, request.name);
    if (existing && (existing.status === 'applied' || existing.status === 'no-changes')) return;
    yield* guard(ctx);
    const deps = ctx.deps;

    let plan: BoundPlan | null = null;
    if (existing?.status === 'planned' && existing.plan_key && existing.digest) {
      plan = yield* restoreSavedPlan(ctx, existing);
    }
    if (!plan) {
      plan = yield* planStage(deps, deps.config, {
        root: request.root,
        stage: request.name,
        operationId: ctx.owner.operation_id,
        sourceCommit: deps.source.commit,
        variables: request.variables,
        mode: request.mode,
      });
    }

    if (!plan.result.hasChanges) {
      yield* putStage(
        ctx,
        stageOf(request, 'no-changes', null, null, plan),
        request.name,
        'no changes',
      );
      return;
    }

    const planKey = `plans/${ctx.env}/${ctx.owner.operation_id}/${request.name}-${plan.digest}.tfplan`;
    if (existing?.plan_key !== planKey) {
      const stored = yield* Effect.result(
        deps.store.putFile(planKey, plan.result.planFile, { ifNoneMatch: '*' }),
      );
      if (Result.isFailure(stored) && stored.failure.code !== 'precondition-failed') {
        return yield* Effect.fail(stored.failure);
      }
      yield* putStage(
        ctx,
        stageOf(request, 'planned', plan.digest, planKey, plan),
        `planned:${request.name}`,
        `plan ${plan.digest} (+${plan.summary.create} ~${plan.summary.update} -${plan.summary.delete})`,
      );
    }
    deps.log.info(
      `${request.root} ${request.name}: +${plan.summary.create} ~${plan.summary.update} -${plan.summary.delete} digest ${plan.digest}`,
    );

    yield* deps.approvals.check({
      environment: ctx.env,
      operationId: ctx.owner.operation_id,
      digest: plan.digest,
      root: request.root,
      stage: request.name,
    });

    yield* ensureDesired(ctx, request.desiredMode, request.desiredStep);
    if (request.direction === 'forward') yield* assertForward(ctx);
    yield* guard(ctx);
    yield* verifyBinding(deps, plan, { sourceCommit: deps.source.commit });
    yield* note(ctx, `apply:${request.name}`);
    yield* deps.tofu.apply(request.root, plan.result.planFile);
    yield* putStage(
      ctx,
      stageOf(request, 'applied', plan.digest, planKey, plan),
      `applied:${request.name}`,
      'applied',
    );
  });
}

function stageOf(
  request: { name: string; root: Root; direction: 'forward' | 'rollback' },
  status: StageRecord['status'],
  digest: string | null,
  planKey: string | null,
  plan: BoundPlan,
): StageRecord {
  return {
    name: request.name,
    root: request.root,
    direction: request.direction,
    status,
    digest,
    plan_key: planKey,
    binding: plan.binding,
    summary: plan.summary,
  };
}

/** Reuse the stored, approved plan if it still binds to current state. */
function restoreSavedPlan(ctx: Ctx, stage: StageRecord) {
  return Effect.gen(function* () {
    const deps = ctx.deps;
    const path = `${deps.planDirectory}/${ctx.owner.operation_id}-${stage.name}.tfplan`;
    const found = yield* deps.store.getFile(stage.plan_key ?? '', path);
    if (!found) return null;
    const binding = stage.binding as BoundPlan['binding'];
    const candidate: BoundPlan = {
      binding,
      digest: stage.digest ?? '',
      result: {
        hasChanges: true,
        planFile: path,
        planJson: null,
        stateSerial: binding.state_serial,
        stateLineage: binding.state_lineage,
      },
      summary: stage.summary ?? { create: 0, update: 0, delete: 0 },
    };
    const verified = yield* Effect.result(
      verifyBinding(deps, candidate, { sourceCommit: deps.source.commit }),
    );
    if (Result.isFailure(verified)) {
      deps.log.info(
        `${stage.name}: saved plan is stale; re-planning (a new approval will be required).`,
      );
      return null;
    }
    return candidate;
  });
}

function appVars(ctx: Ctx, mode: Mode, ingress: boolean, jobs: boolean) {
  return rootVariables(ctx.deps.config, 'app-runtime', { app: { mode, ingress, jobs } });
}

function waitFor(
  ctx: Ctx,
  step: string,
  predicate: (inventory: Inventory) => string | null,
  code: 'health-failed' | 'drain-timeout' | 'invariant-failed',
) {
  return Effect.gen(function* () {
    if (stepDone(ctx, step)) return;
    const deps = ctx.deps;
    const deadline = deps.clock.now().getTime() + deps.drain.timeoutMs;
    let problem: string | null = 'not checked';
    while (problem !== null) {
      yield* guard(ctx);
      problem = predicate(yield* deps.aws.inventory(ctx.env));
      if (problem === null) break;
      if (deps.clock.now().getTime() >= deadline) {
        return yield* Effect.fail(fail(code, `${step}: ${problem}`));
      }
      yield* deps.clock.sleep(deps.drain.pollMs);
    }
    yield* markStep(ctx, step);
  });
}

export function servicesHealthy(inventory: Inventory): string | null {
  const required = ['web', 'identity', 'core'];
  for (const name of required) {
    const service = inventory.services.find((s) => s.name === name);
    if (!service || service.desired < 1) return `service ${name} is not running`;
    if (service.running < service.desired || !service.healthy)
      return `service ${name} is not healthy`;
  }
  return null;
}

export function queuesDrained(inventory: Inventory): string | null {
  const busy = inventory.queues.filter((q) => q.inFlight > 0 && !q.name.endsWith('-dlq'));
  return busy.length === 0 ? null : `${busy.length} queue(s) still have in-flight messages`;
}

/** The dead invariant: no running application/observability EC2, ingress, NAT, or paid endpoints. */
export function deadInvariant(inventory: Inventory): string | null {
  const live = inventory.instances.filter(
    (i) => ['pending', 'running', 'stopping'].includes(i.state) && i.role !== 'other',
  );
  if (live.length > 0) return `${live.length} application/observability instance(s) still running`;
  if (inventory.autoScalingGroups.some((g) => g.desired > 0))
    return 'an Auto Scaling group still has capacity';
  if (inventory.services.some((s) => s.desired > 0 || s.running > 0))
    return 'an ECS service still has tasks';
  if (inventory.loadBalancers.length > 0) return 'a load balancer still exists';
  if (inventory.natGateways.length > 0) return 'a NAT gateway still exists';
  if (inventory.elasticIps.length > 0) return 'an Elastic IP is still allocated';
  if (inventory.interfaceEndpoints.length > 0) return 'a paid interface endpoint still exists';
  if (inventory.publicIpv4 > 0) return 'a public IPv4 address is still in use';
  return null;
}

// ---------------------------------------------------------------- Forward

function forward(ctx: Ctx) {
  return Effect.gen(function* () {
    const j = ctx.handle.journal;
    const { previous_mode: previous, target_mode: target } = j;
    const deps = ctx.deps;
    const desiredStep = 'desired-mode';
    const forwardStage = (
      name: string,
      root: Root,
      variables: Record<string, unknown>,
      mode: Mode | null,
    ) =>
      tofuStage(ctx, {
        name,
        root,
        variables,
        mode,
        direction: 'forward',
        desiredMode: target,
        desiredStep,
      });

    // 1. Observability preflight for dead, before intake closes.
    if (target === 'dead' && !stepDone(ctx, 'o11y-preflight')) {
      yield* guard(ctx);
      const observation = yield* deps.o11y.inspect(ctx.env);
      const decision = decideForDead(ctx.env, observation);
      if (decision.kind === 'reject')
        return yield* Effect.fail(fail('o11y-rejected', decision.reason));
      const record: O11yRecord = {
        decision: decision.kind,
        host_before: observation.host,
        manifest_id: decision.kind === 'adopt' ? decision.manifest.id : null,
        child_operation_id: decision.kind === 'resume-freeze' ? decision.childOperationId : null,
        status: 'pending',
      };
      yield* note(
        ctx,
        'o11y-preflight',
        (x) => ({ ...x, o11y: record, completed_steps: [...x.completed_steps, 'o11y-preflight'] }),
        `observability decision: ${decision.kind}`,
      );
    }

    // 2. Persistent roots first: they publish the interfaces runtime roots read
    //    and only ever change in place (the policy rejects any delete).
    if (j.kind !== 'destroy') {
      yield* forwardStage(
        'database',
        'app-persistent',
        rootVariables(deps.config, 'app-persistent', { aurora_warm: target === 'live' }),
        target,
      );
      yield* forwardStage(
        'o11y-storage',
        'o11y-persistent',
        rootVariables(deps.config, 'o11y-persistent', {}),
        target,
      );
    }

    // 3. Stop intake (close ingress, stop consumers) when leaving a running mode.
    const changingRunningMode = previous !== 'dead' && previous !== target;
    if (changingRunningMode) {
      yield* forwardStage(
        'stop-intake',
        'app-runtime',
        appVars(ctx, previous, false, false),
        previous,
      );
      yield* waitFor(ctx, 'drain', queuesDrained, 'drain-timeout');
    }

    // 4. Freeze or adopt observability (dead only), then reconcile its runtime.
    if (target === 'dead') {
      yield* o11yFreeze(ctx);
      const record = ctx.handle.journal.o11y;
      const hostState: HostState = record?.host_before === 'absent' ? 'absent' : 'stopped';
      yield* forwardStage(
        'o11y-runtime',
        'o11y-runtime',
        rootVariables(deps.config, 'o11y-runtime', { host_state: hostState, cloud_mode: 'dead' }),
        target,
      );
    }

    // 5. Capacity and services for the target with ingress still closed. A
    //    rerun of an already converged running mode reconciles directly to its
    //    final configuration so it never closes healthy ingress.
    const rerun = previous === target && target !== 'dead';
    if (!rerun) {
      yield* forwardStage('capacity', 'app-runtime', appVars(ctx, target, false, false), target);
    }

    if (target === 'dead') {
      yield* waitFor(ctx, 'verify-dead', deadInvariant, 'invariant-failed');
    } else {
      // 6. Healthy before ingress opens.
      yield* waitFor(ctx, 'verify-health', servicesHealthy, 'health-failed');
      yield* forwardStage(
        'open-ingress',
        'app-runtime',
        appVars(ctx, target, true, jobsFor(deps.config, target)),
        target,
      );
      yield* waitFor(ctx, 'verify-ingress', servicesHealthy, 'health-failed');
    }

    yield* note(ctx, 'complete', (x) => ({ ...x, outcome: 'complete' }), `converged to ${target}`);
    yield* release(deps, ctx.env, ctx.owner);
  });
}

function o11yFreeze(ctx: Ctx) {
  return Effect.gen(function* () {
    if (stepDone(ctx, 'o11y-freeze')) return;
    const deps = ctx.deps;
    const record = ctx.handle.journal.o11y;
    if (!record)
      return yield* Effect.fail(fail('o11y-failed', 'Missing observability preflight record.'));
    yield* guard(ctx);
    let manifestId = record.manifest_id;
    switch (record.decision) {
      case 'freeze':
      case 'resume-freeze': {
        yield* ensureDesired(ctx, 'dead', 'desired-mode');
        yield* assertForward(ctx);
        yield* note(ctx, 'o11y-freeze:started');
        const manifest = yield* deps.o11y.freeze(ctx.env, ctx.owner);
        const ok = yield* deps.o11y.verifyManifest(ctx.env, manifest);
        if (!ok)
          return yield* Effect.fail(fail('o11y-failed', 'The freeze manifest did not verify.'));
        manifestId = manifest.id;
        break;
      }
      case 'adopt': {
        const observation = yield* deps.o11y.inspect(ctx.env);
        const manifest = observation.manifests.find((m) => m.id === record.manifest_id);
        if (!manifest || observation.host === 'running' || observation.startedSinceLatestManifest) {
          return yield* Effect.fail(
            fail('o11y-failed', 'The adopted freeze no longer matches the stopped host.'),
          );
        }
        const ok = yield* deps.o11y.verifyManifest(ctx.env, manifest);
        if (!ok)
          return yield* Effect.fail(
            fail('o11y-failed', 'The adopted freeze manifest did not verify.'),
          );
        break;
      }
      case 'skip-no-data':
      case 'none':
        break;
    }
    yield* note(
      ctx,
      'o11y-freeze',
      (x) => ({
        ...x,
        o11y: x.o11y ? { ...x.o11y, manifest_id: manifestId, status: 'complete' } : x.o11y,
        completed_steps: [...x.completed_steps, 'o11y-freeze'],
      }),
      `observability ${record.decision} complete`,
    );
  });
}

// ---------------------------------------------------------------- Rollback

function rollback(ctx: Ctx) {
  return Effect.gen(function* () {
    const deps = ctx.deps;
    const j = ctx.handle.journal;
    const back = j.rollback_target ?? j.previous_mode;
    const rbStage = (
      name: string,
      root: Root,
      variables: Record<string, unknown>,
      mode: Mode | null,
    ) =>
      tofuStage(ctx, {
        name,
        root,
        variables,
        mode,
        direction: 'rollback',
        desiredMode: back,
        desiredStep: 'rb-desired-mode',
      });

    yield* rbStage('rb-capacity', 'app-runtime', appVars(ctx, back, false, false), back);
    if (j.kind !== 'destroy') {
      yield* rbStage(
        'rb-database',
        'app-persistent',
        rootVariables(deps.config, 'app-persistent', { aurora_warm: back === 'live' }),
        back,
      );
    }
    yield* ensureDesired(ctx, back, 'rb-desired-mode');

    const o11y = j.o11y;
    if (back === 'dead') {
      if (o11y || stageRecord(ctx, 'o11y-runtime')) {
        yield* rbStage(
          'rb-o11y-runtime',
          'o11y-runtime',
          rootVariables(deps.config, 'o11y-runtime', {
            host_state: o11y?.host_before === 'absent' ? 'absent' : 'stopped',
            cloud_mode: 'dead',
          }),
          back,
        );
      }
      yield* waitFor(ctx, 'rb-verify-dead', deadInvariant, 'invariant-failed');
    } else {
      if (o11y?.host_before === 'running' && stepDone(ctx, 'o11y-freeze')) {
        yield* rbStage(
          'rb-o11y-runtime',
          'o11y-runtime',
          rootVariables(deps.config, 'o11y-runtime', { host_state: 'running', cloud_mode: back }),
          back,
        );
      }
      yield* waitFor(ctx, 'rb-verify-health', servicesHealthy, 'health-failed');
      yield* rbStage(
        'rb-open-ingress',
        'app-runtime',
        appVars(ctx, back, true, jobsFor(deps.config, back)),
        back,
      );
      yield* waitFor(ctx, 'rb-verify-ingress', servicesHealthy, 'health-failed');
    }

    yield* note(
      ctx,
      'rolled_back',
      (x) => ({
        ...x,
        outcome: 'rolled_back',
        rollback_pending: false,
        o11y:
          x.o11y && x.o11y.status !== 'pending' && back !== 'dead'
            ? { ...x.o11y, status: 'rolled_back' }
            : x.o11y,
      }),
      `rolled back to ${back}`,
    );
    yield* release(deps, ctx.env, ctx.owner);
  });
}

/** Durable rollback intent, recorded before any rollback side effect. */
function beginRollback(ctx: Ctx, error: CloudError | null, reason: string) {
  return note(
    ctx,
    'rollback:intent',
    (x) => ({
      ...x,
      rollback_pending: true,
      rollback_target: x.rollback_target ?? x.previous_mode,
      outcome: 'in_progress',
      failure: error ? { phase: x.phase, code: error.code, message: error.message } : x.failure,
    }),
    reason,
  );
}

// ---------------------------------------------------------------- Driver

const PASS_THROUGH = new Set([
  'fenced',
  'interrupted',
  'lock-held',
  'lock-held-by-prior-execution',
]);

function drive(ctx: Ctx): Effect.Effect<RunResult, CloudError> {
  return Effect.gen(function* () {
    const deps = ctx.deps;
    const body = ctx.handle.journal.rollback_pending ? rollback(ctx) : forward(ctx);
    const first = yield* Effect.result(body);
    if (Result.isSuccess(first)) return result(ctx);

    const error = first.failure;
    if (PASS_THROUGH.has(error.code)) return yield* Effect.fail(error);
    if (error.code === 'approval-required') return yield* pauseFor(ctx, error);
    // FK-003C reported recovery_required: its intake stays closed and the
    // shared lock stays held. Rolling back would restart the host it is
    // recovering, so stop here and let an operator run recovery.
    if (error.code === 'o11y-recovery-required') return yield* recoveryRequired(ctx, error);

    const inRollback = ctx.handle.journal.rollback_pending;
    if (!inRollback && !ctx.handle.journal.mutated) {
      // Nothing changed: record the refusal and release the lock.
      yield* note(
        ctx,
        'aborted',
        (x) => ({
          ...x,
          outcome: 'rolled_back',
          failure: { phase: x.phase, code: error.code, message: error.message },
        }),
        'stopped before any change',
      );
      yield* release(deps, ctx.env, ctx.owner);
      return yield* Effect.fail(error);
    }

    if (!inRollback) {
      yield* beginRollback(ctx, error, `forward failure: ${error.code}`);
      const second = yield* Effect.result(rollback(ctx));
      if (Result.isSuccess(second)) {
        return yield* Effect.fail(
          fail(
            error.code,
            `${error.message} The environment was rolled back to ${ctx.handle.journal.previous_mode}.`,
          ),
        );
      }
      const rbError = second.failure;
      if (PASS_THROUGH.has(rbError.code)) return yield* Effect.fail(rbError);
      if (rbError.code === 'approval-required') return yield* pauseFor(ctx, rbError);
      return yield* recoveryRequired(ctx, rbError);
    }
    return yield* recoveryRequired(ctx, error);
  });
}

function pauseFor(ctx: Ctx, error: CloudError) {
  return Effect.gen(function* () {
    yield* note(
      ctx,
      'awaiting-approval',
      (x) => ({ ...x, outcome: 'paused' }),
      'paused for approval',
    );
    yield* pause(ctx.deps, ctx.env, ctx.owner);
    return {
      operationId: ctx.owner.operation_id,
      outcome: 'paused' as const,
      message: error.message,
    };
  });
}

function recoveryRequired(ctx: Ctx, error: CloudError) {
  return Effect.gen(function* () {
    yield* note(
      ctx,
      ctx.handle.journal.phase,
      (x) => ({
        ...x,
        outcome: 'recovery_required',
        failure: { phase: x.phase, code: error.code, message: error.message },
      }),
      'rollback failed; lock retained',
    );
    return yield* Effect.fail(
      fail(
        error.code,
        `${error.message} Rollback could not complete; the lock is retained. Run cloud-recover after investigating.`,
      ),
    );
  });
}

function result(ctx: Ctx): RunResult {
  const j = ctx.handle.journal;
  return {
    operationId: j.operation_id,
    outcome: j.outcome,
    message:
      j.outcome === 'complete'
        ? `${j.environment} is ${j.target_mode}.`
        : `${j.environment} ${j.outcome}.`,
  };
}

/** `just cloud <env> <mode>` and `just cloud-destroy <env>`. */
export function runTransition(
  deps: Deps,
  request: TransitionRequest,
): Effect.Effect<RunResult, CloudError> {
  return Effect.gen(function* () {
    const env = deps.config.environment;
    if (request.kind === 'destroy' && request.target !== 'dead') {
      return yield* Effect.fail(fail('usage', 'cloud-destroy only reconciles runtime to dead.'));
    }
    yield* preflight(deps);
    const executionId = deps.ids.execution();

    if (request.resumeOperationId) {
      const existing = yield* readJournal(deps.store, env, request.resumeOperationId);
      if (!existing) return yield* Effect.fail(fail('not-found', 'No journal for that operation.'));
      const j = existing.journal;
      if (j.outcome === 'complete' || j.outcome === 'rolled_back') {
        return {
          operationId: j.operation_id,
          outcome: j.outcome,
          message: 'Operation already finished.',
        };
      }
      if (j.source_commit !== deps.source.commit) {
        return yield* Effect.fail(
          fail(
            'plan-mismatch',
            `Resume must run from the operation's source revision ${j.source_commit.slice(0, 12)}.`,
          ),
        );
      }
      if (!j.rollback_pending && j.target_mode !== request.target) {
        return yield* Effect.fail(
          fail(
            'operation-conflict',
            `Operation ${j.operation_id} targets ${j.target_mode}, not ${request.target}.`,
          ),
        );
      }
      const owner = request.fence
        ? yield* fence(deps, env, {
            ...request.fence,
            newExecutionId: executionId,
            owner: deps.owner,
          })
        : yield* acquire(deps, env, {
            operationId: j.operation_id,
            executionId,
            owner: deps.owner,
          });
      if (owner.operation_id !== j.operation_id) {
        return yield* Effect.fail(
          fail('operation-conflict', 'The lock belongs to a different operation.'),
        );
      }
      const ctx: Ctx = { deps, env, owner, handle: existing };
      yield* note(
        ctx,
        j.phase,
        (x) => ({
          ...x,
          execution_id: executionId,
          fencing_generation: owner.fencing_generation,
          outcome: 'in_progress',
        }),
        `resumed by execution ${executionId} (generation ${owner.fencing_generation})`,
      );
      return yield* drive(ctx);
    }

    const lock = yield* readLock(deps, env);
    if (lock && lock.record.state !== 'released') {
      return yield* Effect.fail(
        fail(
          'lock-held',
          `Operation ${lock.record.operation_id} is ${lock.record.state === 'paused' ? 'paused' : 'in progress'}. ` +
            `Resume it with --resume ${lock.record.operation_id}, or run cloud-recover.`,
        ),
      );
    }

    const operationId = deps.ids.operation();
    const owner = yield* acquire(deps, env, { operationId, executionId, owner: deps.owner });
    const control = yield* getControl(deps.store, env);
    const now = deps.clock.now().toISOString();
    const handle = yield* createJournal(deps.store, {
      schema: 1,
      operation_id: operationId,
      kind: request.kind,
      environment: env,
      account_id: deps.config.accountId,
      source_commit: deps.source.commit,
      previous_mode: control.record.desired_mode,
      target_mode: request.target,
      execution_id: executionId,
      fencing_generation: owner.fencing_generation,
      phase: 'recorded',
      outcome: 'in_progress',
      rollback_pending: false,
      rollback_target: null,
      stages: [],
      completed_steps: [],
      mutated: false,
      o11y: null,
      failure: null,
      events: [
        { at: now, phase: 'recorded', note: `${control.record.desired_mode} -> ${request.target}` },
      ],
      created_at: now,
      updated_at: now,
    });
    return yield* drive({ deps, env, owner, handle });
  });
}

/** `just cloud-recover <env>`: fence if needed, then roll back to the previous mode only. */
export function runRecover(
  deps: Deps,
  request: { fence?: TransitionRequest['fence'] },
): Effect.Effect<RunResult, CloudError> {
  return Effect.gen(function* () {
    const env = deps.config.environment;
    yield* preflight(deps);
    const lock = yield* readLock(deps, env);
    if (!lock || lock.record.state === 'released' || !lock.record.operation_id) {
      return { operationId: '', outcome: 'complete', message: 'No operation to recover.' };
    }
    const existing = yield* readJournal(deps.store, env, lock.record.operation_id);
    if (!existing)
      return yield* Effect.fail(fail('not-found', 'The locked operation has no journal.'));
    if (existing.journal.source_commit !== deps.source.commit) {
      return yield* Effect.fail(
        fail(
          'plan-mismatch',
          `Recover must run from source revision ${existing.journal.source_commit.slice(0, 12)}.`,
        ),
      );
    }
    const executionId = deps.ids.execution();
    const owner =
      lock.record.state === 'held'
        ? request.fence
          ? yield* fence(deps, env, {
              ...request.fence,
              newExecutionId: executionId,
              owner: deps.owner,
            })
          : yield* Effect.fail(
              fail(
                'lock-held-by-prior-execution',
                'Recovery of a held lock requires --fence-execution and proof it stopped.',
              ),
            )
        : yield* acquire(deps, env, {
            operationId: lock.record.operation_id,
            executionId,
            owner: deps.owner,
          });
    const ctx: Ctx = { deps, env, owner, handle: existing };
    yield* note(
      ctx,
      existing.journal.phase,
      (x) => ({
        ...x,
        execution_id: executionId,
        fencing_generation: owner.fencing_generation,
        outcome: 'in_progress',
      }),
      `recovery by execution ${executionId}`,
    );
    if (!ctx.handle.journal.rollback_pending) {
      yield* beginRollback(ctx, null, 'operator recovery');
    }
    return yield* drive(ctx);
  });
}

export { CloudError };
