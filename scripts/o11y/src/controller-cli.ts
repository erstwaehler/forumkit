import { Effect } from 'effect';
import { freeze, inspect, verifyManifest } from './controller';
import { ExitCode, fail, O11yError, redact } from './errors';
import { isEnvironment } from './manifest';
import { fromOwnerHandleJson } from './state';
import { wireDev } from './wiring';

/**
 * `scripts/o11y/controller` entry point: the contract FK-003A's `scripts/cloud/src/adapters/o11y.ts` calls.
 * stdout is exactly one JSON document (A parses it directly); errors go to stderr as one JSON line and the exit
 * code follows the lifecycle exit-code table (CONTRACT.md). Production execution is not enabled in FK-003C.
 */

type Flags = Map<string, string | true>;

function parseFlags(argv: readonly string[]): { command: string; flags: Flags } {
  const [command = '', ...rest] = argv;
  const flags: Flags = new Map();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith('--')) {
      throw fail('usage', 'bad_argument', `unexpected argument ${token}`);
    }
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(token.slice(2), next);
      i += 1;
    } else {
      flags.set(token.slice(2), true);
    }
  }
  return { command, flags };
}

const flag = (flags: Flags, name: string): string | undefined => {
  const value = flags.get(name);
  return typeof value === 'string' ? value : undefined;
};

function required(flags: Flags, name: string): string {
  const value = flag(flags, name);
  if (value === undefined || value === '') {
    throw fail('usage', 'missing_flag', `--${name} is required`);
  }
  return value;
}

export async function run(argv: readonly string[]): Promise<unknown> {
  const { command, flags } = parseFlags(argv);
  const environment = required(flags, 'env');
  if (!isEnvironment(environment)) {
    throw fail('usage', 'bad_environment', 'environment must be dev or prod');
  }
  if (!['inspect', 'freeze', 'verify-manifest'].includes(command)) {
    throw fail('usage', 'bad_command', 'command must be inspect, freeze or verify-manifest');
  }
  if (environment === 'prod') {
    // FK-003A treats exit 3 + code `prod_execution_pending` as "controller unavailable" and keeps its read-only
    // inspection fallback and fail-closed freeze.
    throw fail(
      'precondition',
      'prod_execution_pending',
      'production execution of the observability controller is not enabled in FK-003C',
    );
  }
  const { ctx } = await wireDev();
  switch (command) {
    case 'inspect':
      return inspect(ctx);
    case 'freeze': {
      const owner = fromOwnerHandleJson({
        operation_id: required(flags, 'operation-id'),
        execution_id: required(flags, 'execution-id'),
        fencing_generation: Number(required(flags, 'fencing-generation')),
      });
      return freeze(ctx, owner);
    }
    default: {
      const result = await verifyManifest(ctx, required(flags, 'manifest-id'));
      return { verified: result.verified, reason: result.reason };
    }
  }
}

if (import.meta.main) {
  const exit = await Effect.runPromiseExit(
    Effect.tryPromise({
      try: () => run(process.argv.slice(2)),
      catch: (error) =>
        error instanceof O11yError ? error : fail('unexpected', 'unexpected', String(error)),
    }),
  );
  if (exit._tag === 'Success') {
    process.stdout.write(`${JSON.stringify(exit.value)}\n`);
    process.exit(ExitCode.ok);
  }
  const failure = exit.cause.reasons.find((reason) => reason._tag === 'Fail');
  const error =
    failure?._tag === 'Fail'
      ? (failure.error as O11yError)
      : fail('unexpected', 'unexpected', 'unexpected failure');
  process.stderr.write(
    `${JSON.stringify({ error: error.code, kind: error.kind, message: redact(error.message) })}\n`,
  );
  process.exit(error.exitCode);
}
