import { Effect, Result } from 'effect';
import { s3Store } from './adapters/aws-cli';
import { flag, has, type ParsedArgs, parseArgs } from './args';
import { loadEnvironment } from './config';
import { errorEnvelope, okEnvelope } from './contract';
import { getControl, setControl } from './control';
import {
  acquire,
  assertOwner,
  fence,
  heartbeat,
  type LockDeps,
  pause,
  readLock,
  release,
} from './lock';
import {
  CloudError,
  type Environment,
  fail,
  type OwnerHandle,
  parseEnvironment,
  parseMode,
} from './types';

/**
 * Lifecycle contract v1 commands (docs/lifecycle-contract.md):
 *
 *   scripts/cloud/environment-control get --env <env> --json
 *   scripts/cloud/environment-control set --env <env> --mode <mode> <owner flags> --json
 *   scripts/cloud/operation-lock read --env <env> --json
 *   scripts/cloud/operation-lock acquire --env <env> --operation-id <id> --execution-id <id> --owner <name> --json
 *   scripts/cloud/operation-lock assert|heartbeat|pause|release --env <env> <owner flags> --json
 *   scripts/cloud/operation-lock fence --env <env> --operation-id <id> --prior-execution-id <id>
 *       --execution-id <id> --owner <name> --confirm-prior-terminated --reason <text> --json
 *
 * Owner flags: --operation-id <id> --execution-id <id> --fencing-generation <n>
 *
 * The last stdout line is the v1 envelope; the exit code follows the shared
 * table. Every write needs a currently valid owner; there is no unguarded write.
 */

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function required(args: ParsedArgs, name: string): string {
  const value = flag(args, name);
  if (!value || !ID.test(value)) throw fail('usage', `${name} is required (${ID.source}).`);
  return value;
}

function environmentOf(args: ParsedArgs): Environment {
  if (args.positional.length > 1) {
    throw fail('usage', 'Pass the environment with --env; positional arguments are not accepted.');
  }
  return parseEnvironment(flag(args, '--env'));
}

export function ownerFrom(args: ParsedArgs): OwnerHandle {
  const generation = Number(flag(args, '--fencing-generation'));
  if (!Number.isInteger(generation) || generation < 1) {
    throw fail('usage', '--fencing-generation must be a positive integer.');
  }
  return {
    operation_id: required(args, '--operation-id'),
    execution_id: required(args, '--execution-id'),
    fencing_generation: generation,
  };
}

export type DepsFor = (environment: Environment) => Effect.Effect<LockDeps, CloudError>;

const clock = { now: () => new Date(), sleep: (ms: number) => Effect.sleep(`${ms} millis`) };

export const awsDeps: DepsFor = (environment) =>
  Effect.map(loadEnvironment(environment), (config) => ({ store: s3Store(config), clock }));

export function environmentControl(
  argv: readonly string[],
  depsFor: DepsFor = awsDeps,
): Effect.Effect<unknown, CloudError> {
  return Effect.gen(function* () {
    const args = yield* Effect.try({ try: () => parseArgs(argv), catch: asCloudError });
    const command = args.positional[0];
    const environment = yield* Effect.try({ try: () => environmentOf(args), catch: asCloudError });
    const deps = yield* depsFor(environment);
    if (command === 'get') return (yield* getControl(deps.store, environment)).record;
    if (command === 'set') {
      const mode = yield* Effect.try({
        try: () => parseMode(flag(args, '--mode')),
        catch: asCloudError,
      });
      const owner = yield* Effect.try({ try: () => ownerFrom(args), catch: asCloudError });
      yield* assertOwner(deps, environment, owner);
      const current = yield* getControl(deps.store, environment);
      return yield* setControl(deps, environment, mode, owner.operation_id, {
        etag: current.etag,
        generation: current.record.generation,
      });
    }
    return yield* Effect.fail(fail('usage', 'environment-control get|set --env <env> ...'));
  });
}

export function operationLock(
  argv: readonly string[],
  depsFor: DepsFor = awsDeps,
): Effect.Effect<unknown, CloudError> {
  return Effect.gen(function* () {
    const args = yield* Effect.try({ try: () => parseArgs(argv), catch: asCloudError });
    const command = args.positional[0];
    const environment = yield* Effect.try({ try: () => environmentOf(args), catch: asCloudError });
    const deps = yield* depsFor(environment);
    const owner = () => Effect.try({ try: () => ownerFrom(args), catch: asCloudError });
    const arg = (name: string) =>
      Effect.try({ try: () => required(args, name), catch: asCloudError });
    switch (command) {
      case 'read':
        return (yield* readLock(deps, environment))?.record ?? null;
      case 'acquire':
        return yield* acquire(deps, environment, {
          operationId: yield* arg('--operation-id'),
          executionId: yield* arg('--execution-id'),
          owner: yield* arg('--owner'),
        });
      case 'assert':
        yield* assertOwner(deps, environment, yield* owner());
        return { owner: true };
      case 'heartbeat':
        yield* heartbeat(deps, environment, yield* owner());
        return { heartbeat: true };
      case 'pause':
        yield* pause(deps, environment, yield* owner());
        return { paused: true };
      case 'release':
        yield* release(deps, environment, yield* owner());
        return { released: true };
      case 'fence':
        return yield* fence(deps, environment, {
          operationId: yield* arg('--operation-id'),
          priorExecutionId: yield* arg('--prior-execution-id'),
          newExecutionId: yield* arg('--execution-id'),
          owner: yield* arg('--owner'),
          confirmPriorTerminated: has(args, '--confirm-prior-terminated'),
          reason: flag(args, '--reason') ?? '',
        });
      default:
        return yield* Effect.fail(
          fail(
            'usage',
            'operation-lock read|acquire|assert|heartbeat|pause|release|fence --env <env> ...',
          ),
        );
    }
  });
}

function asCloudError(error: unknown): CloudError {
  return error instanceof CloudError ? error : fail('usage', String(error));
}

/** Runs a command and returns the envelope line and exit code (no process I/O). */
export async function runContract(
  program: Effect.Effect<unknown, CloudError>,
): Promise<{ line: string; exitCode: number }> {
  const result = await Effect.runPromise(
    Effect.result(
      Effect.suspend(() => program).pipe(Effect.catchDefect((d) => Effect.fail(asCloudError(d)))),
    ),
  );
  if (Result.isSuccess(result)) return { line: okEnvelope(result.success), exitCode: 0 };
  return errorEnvelope(result.failure);
}

if (import.meta.main) {
  const [tool, ...rest] = Bun.argv.slice(2);
  const program = tool === 'environment-control' ? environmentControl(rest) : operationLock(rest);
  const { line, exitCode } = await runContract(program);
  console.log(line);
  process.exit(exitCode);
}
