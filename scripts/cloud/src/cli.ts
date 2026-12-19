import { Effect, Result } from 'effect';
import { awsRead, s3Store } from './adapters/aws-cli';
import { o11yController } from './adapters/o11y';
import { privateTempDir } from './adapters/process';
import { gitSource } from './adapters/source';
import { tofuCli } from './adapters/tofu-cli';
import {
  type ApprovalRecord,
  approvalKey,
  developmentApprovals,
  productionApprovals,
} from './approval';
import { DIGEST, flag, flags, has, type ParsedArgs, parseArgs } from './args';
import { runBootstrap } from './bootstrap';
import { loadEnvironment } from './config';
import { writeJsonObject } from './json-store';
import type { ApprovalRequest, Approvals } from './ports';
import { buildStatus, formatStatus } from './status';
import { type Deps, runRecover, runTransition, type TransitionRequest } from './transition';
import { CloudError, type Environment, fail, parseEnvironment, parseMode } from './types';

const USAGE = `Usage (scripts/cloud/cloud):
  bootstrap <dev|prod> [--approve <digest>] [--plan-dir <dir>] [--break-glass-reason <text>]
  apply     <dev|prod> <dead|slim|live> [--approve <digest>]... [--resume <operation-id>]
            [--fence-execution <id> --confirm-prior-terminated --reason <text>]
  destroy   <dev|prod> [same options as apply]       runtime-only reconciliation to dead
  status    <dev|prod> [--json]                      read-only
  recover   <dev|prod> [--approve <digest>]... [--fence-execution <id> --confirm-prior-terminated --reason <text>]
  approve   prod <operation-id> <digest> --ticket <change-id>   (approver role only)

There is no auto-approve. Every plan with changes prints a digest that must be
approved explicitly (dev: --approve or interactive; prod: protected approval record).`;

function realDeps(environment: Environment, args: ParsedArgs) {
  return Effect.gen(function* () {
    const config = yield* loadEnvironment(environment);
    const store = s3Store(config);
    const aws = awsRead(config);
    const source = yield* gitSource();
    const work = yield* privateTempDir(`forumkit-cloud-${environment}`);
    const approvedDigests = flags(args, '--approve');
    for (const d of approvedDigests) {
      if (!DIGEST.test(d))
        return yield* Effect.fail(fail('usage', '--approve expects a 64-character plan digest.'));
    }
    const interactive = process.stdin.isTTY === true && approvedDigests.length === 0;
    const approvals: Approvals =
      environment === 'prod'
        ? productionApprovals({ store, aws, config })
        : developmentApprovals({
            approvedDigests,
            confirm: interactive
              ? (request: ApprovalRequest) =>
                  Effect.sync(() =>
                    prompt(
                      `Approve ${request.root} (${request.stage}) plan ${request.digest}? Type its first 16 characters to approve:`,
                    ),
                  )
              : null,
          });
    const identity = yield* aws.callerIdentity();
    const deps: Deps = {
      config,
      store,
      tofu: tofuCli(config, work),
      aws,
      o11y: yield* o11yController(config),
      approvals,
      clock: { now: () => new Date(), sleep: (ms) => Effect.sleep(`${ms} millis`) },
      log: { info: (line) => console.log(line) },
      source,
      ids: {
        operation: () =>
          `${new Date().toISOString().replaceAll(/[:.]/g, '').slice(0, 15)}-${crypto.randomUUID().slice(0, 8)}`,
        execution: () => crypto.randomUUID(),
      },
      owner: identity.arn,
      drain: { timeoutMs: 15 * 60_000, pollMs: 15_000 },
      planDirectory: work,
    };
    return deps;
  });
}

function fenceOption(args: ParsedArgs): TransitionRequest['fence'] {
  const prior = flag(args, '--fence-execution');
  if (!prior) return undefined;
  return {
    priorExecutionId: prior,
    confirmPriorTerminated: has(args, '--confirm-prior-terminated'),
    reason: flag(args, '--reason') ?? '',
  };
}

function program(argv: readonly string[]): Effect.Effect<string, CloudError> {
  return Effect.gen(function* () {
    const args = parseArgs(argv);
    const [command, envArg, third, fourth] = args.positional;
    if (!command || command === 'help') return USAGE;
    const environment = parseEnvironment(envArg);

    switch (command) {
      case 'apply':
      case 'destroy': {
        const target = command === 'destroy' ? 'dead' : parseMode(third);
        const deps = yield* realDeps(environment, args);
        const resume = flag(args, '--resume');
        const fenceRequest = fenceOption(args);
        const result = yield* runTransition(deps, {
          target,
          kind: command === 'destroy' ? 'destroy' : 'transition',
          ...(resume ? { resumeOperationId: resume } : {}),
          ...(fenceRequest ? { fence: fenceRequest } : {}),
        });
        return result.outcome === 'paused'
          ? `Operation ${result.operationId} paused: ${result.message}\nResume with --resume ${result.operationId} after approval.`
          : `Operation ${result.operationId}: ${result.outcome}. ${result.message}`;
      }
      case 'recover': {
        const deps = yield* realDeps(environment, args);
        const fenceRequest = fenceOption(args);
        const result = yield* runRecover(deps, fenceRequest ? { fence: fenceRequest } : {});
        return `Recovery ${result.operationId}: ${result.outcome}. ${result.message}`;
      }
      case 'status': {
        const config = yield* loadEnvironment(environment);
        const aws = awsRead(config);
        const report = yield* buildStatus(
          { store: s3Store(config), aws, o11y: yield* o11yController(config) },
          environment,
        );
        return has(args, '--json') ? JSON.stringify(report, null, 2) : formatStatus(report);
      }
      case 'approve': {
        if (environment !== 'prod') {
          return yield* Effect.fail(
            fail('usage', 'Development approvals are given with --approve on the run itself.'),
          );
        }
        const operationId = third;
        const digest = fourth;
        const ticket = flag(args, '--ticket');
        if (!operationId || !digest || !DIGEST.test(digest) || !ticket) {
          return yield* Effect.fail(
            fail('usage', 'approve prod <operation-id> <digest> --ticket <change-id>'),
          );
        }
        const config = yield* loadEnvironment(environment);
        const identity = yield* awsRead(config).callerIdentity();
        if (identity.account !== config.accountId)
          return yield* Effect.fail(fail('wrong-account', 'Wrong account.'));
        const record: ApprovalRecord = {
          schema: 1,
          environment: 'prod',
          operation_id: operationId,
          digest,
          approver: identity.arn,
          approved_at: new Date().toISOString(),
          ticket,
        };
        // The bucket policy only lets the approver role write approvals/*.
        yield* writeJsonObject(
          s3Store(config),
          approvalKey({ environment: 'prod', operationId, digest }),
          record,
          {
            ifNoneMatch: '*',
          },
        );
        return `Approved ${digest} for operation ${operationId}.`;
      }
      case 'bootstrap':
        return yield* runBootstrap(environment, {
          approve: flag(args, '--approve'),
          planDir: flag(args, '--plan-dir'),
          breakGlassReason: flag(args, '--break-glass-reason'),
        });
      default:
        return yield* Effect.fail(fail('usage', USAGE));
    }
  });
}

if (import.meta.main) {
  const exit = await Effect.runPromise(
    Effect.result(
      Effect.suspend(() => program(Bun.argv.slice(2))).pipe(
        Effect.catchDefect((d) =>
          Effect.fail(d instanceof CloudError ? d : fail('usage', String(d))),
        ),
      ),
    ),
  );
  if (Result.isSuccess(exit)) {
    console.log(exit.success);
  } else {
    console.error(`cloud: [${exit.failure.code}] ${exit.failure.message}`);
    process.exit(exit.failure.code === 'approval-required' ? 3 : 1);
  }
}
