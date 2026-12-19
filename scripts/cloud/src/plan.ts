import { Effect } from 'effect';
import type { EnvironmentConfig } from './config';
import { canonicalJson, sha256 } from './json-store';
import { evaluatePlan, summarizeChanges } from './policy';
import type { PlanResult, Tofu } from './ports';
import { type CloudError, fail, type Mode, type Root } from './types';

/**
 * A plan binding ties a saved plan to everything an approval is about. The
 * approval names its digest; apply re-derives the binding immediately before
 * applying and refuses any difference (plan substitution, state drift,
 * different source revision, account, or environment).
 */
export interface PlanBinding {
  readonly schema: 1;
  readonly environment: string;
  readonly account_id: string;
  readonly region: string;
  readonly root: Root;
  readonly stage: string;
  readonly operation_id: string;
  readonly source_commit: string;
  readonly state_serial: number;
  readonly state_lineage: string;
  readonly variables_sha256: string;
  readonly plan_file_sha256: string;
}

export interface BoundPlan {
  readonly binding: PlanBinding;
  readonly digest: string;
  readonly result: PlanResult;
  readonly summary: { create: number; update: number; delete: number };
}

export function bindingDigest(binding: PlanBinding): string {
  return sha256(canonicalJson(binding));
}

export function planStage(
  deps: { tofu: Tofu },
  config: EnvironmentConfig,
  request: {
    root: Root;
    stage: string;
    operationId: string;
    sourceCommit: string;
    variables: Record<string, unknown>;
    mode: Mode | null;
  },
): Effect.Effect<BoundPlan, CloudError> {
  return Effect.gen(function* () {
    const result = yield* deps.tofu.plan(request.root, request.variables, {});
    const violations = evaluatePlan(result.planJson, {
      environment: config.environment,
      accountId: config.accountId,
      root: request.root,
      mode: request.mode,
    });
    if (violations.length > 0) {
      const lines = violations.map((v) => `  - [${v.rule}] ${v.address}: ${v.message}`).join('\n');
      return yield* Effect.fail(
        fail(
          'policy-violation',
          `Plan for ${request.root} (${request.stage}) violates policy:\n${lines}`,
        ),
      );
    }
    const planFileSha = yield* deps.tofu.fileDigest(result.planFile);
    const binding: PlanBinding = {
      schema: 1,
      environment: config.environment,
      account_id: config.accountId,
      region: config.region,
      root: request.root,
      stage: request.stage,
      operation_id: request.operationId,
      source_commit: request.sourceCommit,
      state_serial: result.stateSerial,
      state_lineage: result.stateLineage,
      variables_sha256: sha256(canonicalJson(request.variables)),
      plan_file_sha256: planFileSha,
    };
    return {
      binding,
      digest: bindingDigest(binding),
      result,
      summary: summarizeChanges(result.planJson),
    };
  });
}

/** Re-verify the binding right before apply. */
export function verifyBinding(
  deps: { tofu: Tofu },
  plan: BoundPlan,
  expected: { sourceCommit: string },
): Effect.Effect<void, CloudError> {
  return Effect.gen(function* () {
    const fileSha = yield* deps.tofu.fileDigest(plan.result.planFile);
    const state = yield* deps.tofu.currentState(plan.binding.root);
    const rebound: PlanBinding = {
      ...plan.binding,
      plan_file_sha256: fileSha,
      state_serial: state.serial,
      state_lineage: state.lineage,
      source_commit: expected.sourceCommit,
    };
    if (bindingDigest(rebound) !== plan.digest) {
      return yield* Effect.fail(
        fail(
          'plan-mismatch',
          `The ${plan.binding.root} plan no longer matches its approved binding (plan file, state, or source changed). Re-plan.`,
        ),
      );
    }
  });
}
