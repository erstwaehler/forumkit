import { Effect } from 'effect';
import type { EnvironmentConfig } from './config';
import { readJsonObject } from './json-store';
import type { ApprovalRequest, Approvals, AwsRead, ObjectStore } from './ports';
import { fail } from './types';

/**
 * There is no generic auto-approve. Each plan digest must be approved
 * individually:
 *
 * - dev: the operator passes `--approve <digest>` for the exact digest the
 *   controller printed, or confirms it interactively by typing its first 16
 *   characters. A digest from another plan never matches.
 * - prod: an approval record must exist at
 *   approvals/prod/<operation_id>/<digest>.json. Only the approver role can
 *   write that prefix (bucket policy), the controller role cannot, and the
 *   controller itself must be running as the production apply role, which
 *   only the protected `production` GitHub environment can assume.
 */

export interface ApprovalRecord {
  readonly schema: 1;
  readonly environment: string;
  readonly operation_id: string;
  readonly digest: string;
  readonly approver: string;
  readonly approved_at: string;
  readonly ticket: string;
}

export function approvalKey(request: { environment: string; operationId: string; digest: string }) {
  return `approvals/${request.environment}/${request.operationId}/${request.digest}.json`;
}

export function developmentApprovals(options: {
  readonly approvedDigests: readonly string[];
  readonly confirm: ((request: ApprovalRequest) => Effect.Effect<string | null>) | null;
}): Approvals {
  return {
    check: (request) =>
      Effect.gen(function* () {
        if (request.environment !== 'dev') {
          return yield* Effect.fail(
            fail('approval-invalid', 'Development approvals cannot approve production.'),
          );
        }
        if (options.approvedDigests.includes(request.digest)) return;
        if (options.confirm) {
          const typed = yield* options.confirm(request);
          if (typed !== null && typed.length >= 16 && request.digest.startsWith(typed)) return;
          return yield* Effect.fail(
            fail('approval-invalid', 'Confirmation did not match the plan digest.'),
          );
        }
        return yield* Effect.fail(
          fail(
            'approval-required',
            `Approval required for ${request.root} (${request.stage}). Review the plan, then rerun with --approve ${request.digest}`,
          ),
        );
      }),
  };
}

export function productionApprovals(deps: {
  readonly store: ObjectStore;
  readonly aws: AwsRead;
  readonly config: EnvironmentConfig;
}): Approvals {
  return {
    check: (request) =>
      Effect.gen(function* () {
        if (request.environment !== 'prod' || deps.config.environment !== 'prod') {
          return yield* Effect.fail(
            fail('approval-invalid', 'Production approvals apply only to production.'),
          );
        }
        const identity = yield* deps.aws.callerIdentity();
        const roleName = deps.config.roles.apply.split('/').pop();
        if (
          identity.account !== deps.config.accountId ||
          !identity.arn.startsWith(
            `arn:aws:sts::${deps.config.accountId}:assumed-role/${roleName}/`,
          )
        ) {
          return yield* Effect.fail(
            fail(
              'wrong-role',
              'Production writes must run as the short-lived production apply role.',
            ),
          );
        }
        const stored = yield* readJsonObject<ApprovalRecord>(deps.store, approvalKey(request));
        if (!stored) {
          return yield* Effect.fail(
            fail(
              'approval-required',
              `Protected approval required for ${request.root} (${request.stage}). An approver must run: ` +
                `just cloud-approve prod ${request.operationId} ${request.digest}`,
            ),
          );
        }
        const record = stored.value;
        if (
          record.schema !== 1 ||
          record.environment !== 'prod' ||
          record.operation_id !== request.operationId ||
          record.digest !== request.digest
        ) {
          return yield* Effect.fail(
            fail('approval-invalid', 'The approval record does not match this plan.'),
          );
        }
        if (
          !record.approver.includes(`:assumed-role/${deps.config.roles.approver.split('/').pop()}/`)
        ) {
          return yield* Effect.fail(
            fail('approval-invalid', 'The approval was not written by the approver role.'),
          );
        }
      }),
  };
}
