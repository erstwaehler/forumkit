import { Effect, Result } from 'effect';
import { s3Store } from './adapters/aws-cli';
import { flag, has, parseArgs } from './args';
import { loadEnvironment } from './config';
import { getControl, setControl } from './control';
import { acquire, assertOwner, fence, heartbeat, pause, readLock, release } from './lock';
import { type CloudError, fail, type OwnerHandle, parseEnvironment, parseMode } from './types';

/**
 * Shared interfaces for FK-003C (see docs/interfaces.md):
 *
 *   scripts/cloud/environment-control get <env>
 *   scripts/cloud/environment-control set <env> <mode> --owner-handle <json>
 *   scripts/cloud/operation-lock status|acquire|assert|heartbeat|pause|release|fence <env> ...
 *
 * Output is JSON on stdout. `set` and every lock mutation require the caller
 * to present a currently valid owner handle; there is no unguarded write.
 */

const clock = { now: () => new Date(), sleep: (ms: number) => Effect.sleep(`${ms} millis`) };

function handleFrom(json: string | undefined): Effect.Effect<OwnerHandle, CloudError> {
  return Effect.try({
    try: () => {
      const parsed = JSON.parse(json ?? '') as OwnerHandle;
      if (
        !parsed.operation_id ||
        !parsed.execution_id ||
        !Number.isInteger(parsed.fencing_generation)
      )
        throw new Error();
      return parsed;
    },
    catch: () =>
      fail('usage', '--owner-handle must be the JSON handle printed by operation-lock acquire.'),
  });
}

export function environmentControl(argv: readonly string[]): Effect.Effect<string, CloudError> {
  return Effect.gen(function* () {
    const args = parseArgs(argv);
    const [command, envArg, modeArg] = args.positional;
    const environment = parseEnvironment(envArg);
    const config = yield* loadEnvironment(environment);
    const store = s3Store(config);
    if (command === 'get') {
      const current = yield* getControl(store, environment);
      return JSON.stringify(current.record);
    }
    if (command === 'set') {
      const mode = parseMode(modeArg);
      const owner = yield* handleFrom(flag(args, '--owner-handle'));
      yield* assertOwner({ store, clock }, environment, owner);
      const current = yield* getControl(store, environment);
      const record = yield* setControl({ store, clock }, environment, mode, owner.operation_id, {
        etag: current.etag,
        generation: current.record.generation,
      });
      return JSON.stringify(record);
    }
    return yield* Effect.fail(
      fail('usage', 'environment-control get <env> | set <env> <mode> --owner-handle <json>'),
    );
  });
}

export function operationLock(argv: readonly string[]): Effect.Effect<string, CloudError> {
  return Effect.gen(function* () {
    const args = parseArgs(argv);
    const [command, envArg] = args.positional;
    const environment = parseEnvironment(envArg);
    const config = yield* loadEnvironment(environment);
    const deps = { store: s3Store(config), clock };
    switch (command) {
      case 'status':
        return JSON.stringify((yield* readLock(deps, environment))?.record ?? null);
      case 'acquire': {
        const operationId = flag(args, '--operation-id');
        const owner = flag(args, '--owner');
        if (!operationId || !owner)
          return yield* Effect.fail(
            fail('usage', 'acquire <env> --operation-id <id> --owner <name>'),
          );
        return JSON.stringify(
          yield* acquire(deps, environment, {
            operationId,
            executionId: crypto.randomUUID(),
            owner,
          }),
        );
      }
      case 'assert':
        yield* assertOwner(deps, environment, yield* handleFrom(flag(args, '--owner-handle')));
        return '{"owner":true}';
      case 'heartbeat':
        yield* heartbeat(deps, environment, yield* handleFrom(flag(args, '--owner-handle')));
        return '{"heartbeat":true}';
      case 'pause':
        yield* pause(deps, environment, yield* handleFrom(flag(args, '--owner-handle')));
        return '{"paused":true}';
      case 'release':
        yield* release(deps, environment, yield* handleFrom(flag(args, '--owner-handle')));
        return '{"released":true}';
      case 'fence': {
        const prior = flag(args, '--prior-execution');
        const owner = flag(args, '--owner');
        if (!prior || !owner)
          return yield* Effect.fail(
            fail(
              'usage',
              'fence <env> --prior-execution <id> --owner <name> --confirm-prior-terminated --reason <text>',
            ),
          );
        return JSON.stringify(
          yield* fence(deps, environment, {
            priorExecutionId: prior,
            newExecutionId: crypto.randomUUID(),
            owner,
            confirmPriorTerminated: has(args, '--confirm-prior-terminated'),
            reason: flag(args, '--reason') ?? '',
          }),
        );
      }
      default:
        return yield* Effect.fail(
          fail(
            'usage',
            'operation-lock status|acquire|assert|heartbeat|pause|release|fence <env> ...',
          ),
        );
    }
  });
}

if (import.meta.main) {
  const [tool, ...rest] = Bun.argv.slice(2);
  const program = tool === 'environment-control' ? environmentControl(rest) : operationLock(rest);
  const result = await Effect.runPromise(
    Effect.result(
      Effect.suspend(() => program).pipe(
        Effect.catchDefect((d) =>
          Effect.fail(
            d instanceof Error && 'code' in d ? (d as CloudError) : fail('usage', String(d)),
          ),
        ),
      ),
    ),
  );
  if (Result.isSuccess(result)) console.log(result.success);
  else {
    console.error(JSON.stringify({ error: result.failure.code, message: result.failure.message }));
    process.exit(1);
  }
}
