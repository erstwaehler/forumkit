import { Effect } from 'effect';
import { ExitCode, fail, O11yError, redact } from './errors';
import { isEnvironment } from './manifest';
import { capture, down, recover, status, up } from './ops';
import { cutover, restore } from './restore';
import { retire } from './retention';
import { wireDev } from './wiring';

const COMMANDS = [
  'up',
  'down',
  'backup',
  'freeze',
  'restore',
  'cutover',
  'recover',
  'status',
  'retire',
] as const;
type Command = (typeof COMMANDS)[number];

/** Ordered phases per command: what `--dry-run` prints and what the journal records. */
export const PLANS: Record<Command, readonly string[]> = {
  up: [
    'preflight(env marker, no overwrite, no freeze in progress)',
    'init_data_dir',
    'start_services(prometheus,loki,tempo,alertmanager,grafana)',
    'open_intake(otel-collector last)',
  ],
  down: [
    'lock',
    'intake_closed(stop collector, record time)',
    'loki_flush',
    'tempo_drain(35s from collector stop)',
    'tempo_clean_stop',
    'stop(grafana,alertmanager,loki,prometheus)',
    'runtime_removed(data retained)',
  ],
  backup: [
    'lock',
    'intake_closed',
    'loki_flush',
    'baseline',
    'tempo_drain+clean_stop',
    'stop_writers',
    'inventory',
    'archive',
    'object_inventory',
    'verify_assets',
    'manifest(write-once, read-back)',
    'restart_services',
    'reopen_intake',
  ],
  freeze: [
    'lock',
    'intake_closed',
    'loki_flush',
    'baseline',
    'tempo_drain+clean_stop',
    'stop_writers',
    'inventory',
    'archive',
    'object_inventory',
    'verify_assets',
    'manifest(write-once, read-back)',
    'runtime_removed(only after verified manifest)',
  ],
  restore: [
    'lock',
    'manifest(env, digest, version checks)',
    'download+verify assets',
    'extract+inventory compare(WAL aware)',
    'stage objects(new prefix)',
    'tsdb list + grafana integrity',
    'isolated verification stack',
    'replay baseline probes',
    'report',
  ],
  cutover: [
    'lock',
    'require passed restore report',
    'require stack stopped',
    'swap data/objects (previous preserved)',
  ],
  recover: [
    'fence previous writer',
    'restart stopped services',
    'verify readiness',
    'settle operation',
  ],
  status: ['read-only'],
  retire: [
    'lock',
    'plan(7 daily/4 weekly/3 monthly, last-known-good kept)',
    'delete only unreferenced versions',
  ],
};

type Parsed = {
  readonly env: string;
  readonly command: string;
  readonly flags: Map<string, string | true>;
};

export function parseArgs(argv: readonly string[]): Parsed {
  const [env = '', command = '', ...rest] = argv;
  const flags = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i] as string;
    if (!token.startsWith('--')) {
      throw fail('usage', 'bad_argument', `unexpected argument ${token}`);
    }
    const name = token.slice(2);
    const next = rest[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(name, next);
      i += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { env, command, flags };
}

const flag = (parsed: Parsed, name: string): string | undefined => {
  const value = parsed.flags.get(name);
  return typeof value === 'string' ? value : undefined;
};

/** Production is plan-only in FK-003C: the cloud controller and approved infrastructure do not exist yet. */
function prodGate(parsed: Parsed, command: Command): { plan: Record<string, unknown> } {
  const required = ['O11Y_ACCOUNT_ID', 'O11Y_REGION', 'O11Y_ARCHIVE_BUCKET', 'O11Y_KMS_KEY_ARN'];
  const missing = required.filter((name) => (process.env[name] ?? '') === '');
  if (missing.length > 0) {
    throw fail('usage', 'missing_inputs', `production requires explicit ${missing.join(', ')}`);
  }
  if (process.env['O11Y_REGION'] !== 'eu-central-1') {
    throw fail(
      'precondition',
      'wrong_region',
      'production observability is pinned to eu-central-1',
    );
  }
  const operationId = flag(parsed, 'operation-id');
  if (operationId === undefined && command !== 'status') {
    throw fail(
      'usage',
      'missing_operation_id',
      'production commands need an explicit --operation-id',
    );
  }
  const mutating = command !== 'status';
  if (!parsed.flags.has('dry-run') && mutating) {
    if ((flag(parsed, 'approval-ref') ?? '') === '') {
      throw fail(
        'approval',
        'approval_required',
        'production mutations need a protected --approval-ref',
      );
    }
    throw fail(
      'precondition',
      'prod_execution_pending',
      'production execution is not enabled in FK-003C; no AWS writes are performed (use --dry-run)',
    );
  }
  return {
    plan: {
      environment: 'prod',
      command,
      account_id: process.env['O11Y_ACCOUNT_ID'],
      region: process.env['O11Y_REGION'],
      archive: `s3://${process.env['O11Y_ARCHIVE_BUCKET']}/${process.env['O11Y_ARCHIVE_PREFIX'] ?? 'forumkit-o11y'}/prod/`,
      operation_id: operationId ?? null,
      phases: PLANS[command],
      dry_run: true,
    },
  };
}

async function execute(argv: readonly string[]): Promise<unknown> {
  const parsed = parseArgs(argv);
  if (!isEnvironment(parsed.env)) {
    throw fail('usage', 'bad_environment', 'environment must be dev or prod');
  }
  if (!(COMMANDS as readonly string[]).includes(parsed.command)) {
    throw fail('usage', 'bad_command', `command must be one of ${COMMANDS.join(', ')}`);
  }
  const command = parsed.command as Command;
  if (parsed.env === 'prod') {
    return prodGate(parsed, command).plan;
  }
  if (parsed.flags.has('dry-run')) {
    return { environment: 'dev', command, phases: PLANS[command], dry_run: true };
  }
  const { ctx, harness } = await wireDev();
  const operationId = flag(parsed, 'operation-id');
  const options = {
    ...(operationId === undefined ? {} : { operationId }),
    resume: parsed.flags.has('resume'),
  };
  switch (command) {
    case 'up':
      return up(ctx, options);
    case 'down':
      return down(ctx, options);
    case 'backup':
      return capture(ctx, 'backup', options);
    case 'freeze':
      return capture(ctx, 'freeze', options);
    case 'status':
      return status(ctx);
    case 'recover':
      return recover(ctx, operationId === undefined ? {} : { operationId });
    case 'retire':
      return retire(ctx, { dryRun: !parsed.flags.has('apply') });
    case 'restore': {
      const manifestId = flag(parsed, 'manifest');
      if (manifestId === undefined) {
        throw fail(
          'usage',
          'manifest_required',
          'restore requires an explicit --manifest <backup-id>',
        );
      }
      const expected = flag(parsed, 'expect-sha256');
      const restoreId = flag(parsed, 'restore-id');
      return restore(ctx, harness, {
        manifestId,
        ...(expected === undefined ? {} : { expectedManifestSha256: expected }),
        ...(restoreId === undefined ? {} : { restoreId }),
      });
    }
    case 'cutover': {
      const restoreId = flag(parsed, 'restore-id');
      if (restoreId === undefined) {
        throw fail('usage', 'restore_id_required', 'cutover requires --restore-id');
      }
      return cutover(ctx, restoreId);
    }
  }
}

const program = Effect.tryPromise({
  try: () => execute(process.argv.slice(2)),
  catch: (error) =>
    error instanceof O11yError ? error : fail('unexpected', 'unexpected', String(error)),
});

const exit = await Effect.runPromiseExit(program);
if (exit._tag === 'Success') {
  process.stdout.write(`${JSON.stringify({ ok: true, result: exit.value }, null, 2)}\n`);
  process.exit(ExitCode.ok);
}
const reasons = exit.cause.reasons;
const failure = reasons.find((reason) => reason._tag === 'Fail');
const error =
  failure?._tag === 'Fail'
    ? (failure.error as O11yError)
    : fail('unexpected', 'unexpected', 'unexpected failure');
process.stdout.write(
  `${JSON.stringify({ ok: false, error: { kind: error.kind, code: error.code, message: redact(error.message) } })}\n`,
);
process.exit(error.exitCode);
