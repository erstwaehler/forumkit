import { canonicalJson, sha256 } from './json-store';
import type { O11yManifest } from './ports';
import { CloudError, type Environment, type ErrorCode, fail } from './types';

/**
 * Lifecycle contract between FK-003A (Cloud) and FK-003C (observability).
 * Specification: infrastructure/opentofu/docs/lifecycle-contract.md.
 *
 * Everything here is pure so both sides can test against the same vectors.
 */

export const LIFECYCLE_CONTRACT = 'forumkit-lifecycle/v1';
export const MANIFEST_VERSION = 'forumkit-observability-backup/v1';
export const ARCHIVE_PREFIX = 'forumkit-o11y';

/** Exit codes shared by `scripts/cloud/operation-lock`, `environment-control`, and the FK-003C CLI. */
export const ExitCode = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  precondition: 3,
  lock: 4,
  integrity: 5,
  approval: 6,
  recoveryRequired: 7,
  timeout: 9,
} as const;
export type ExitKind = keyof typeof ExitCode;

const KIND_BY_CODE: Partial<Record<ErrorCode, ExitKind>> = {
  usage: 'usage',
  config: 'precondition',
  'wrong-account': 'precondition',
  'wrong-region': 'precondition',
  'wrong-role': 'precondition',
  'dirty-source': 'precondition',
  'not-found': 'precondition',
  'precondition-failed': 'precondition',
  'policy-violation': 'precondition',
  'o11y-rejected': 'precondition',
  'stale-lock-unproven': 'precondition',
  'lock-held': 'lock',
  'lock-held-by-prior-execution': 'lock',
  fenced: 'lock',
  'plan-mismatch': 'integrity',
  'invariant-failed': 'integrity',
  'contract-violation': 'integrity',
  'approval-required': 'approval',
  'approval-invalid': 'approval',
  'o11y-recovery-required': 'recoveryRequired',
  'drain-timeout': 'timeout',
  'o11y-timeout': 'timeout',
};

export function exitKindFor(code: ErrorCode): ExitKind {
  return KIND_BY_CODE[code] ?? 'unexpected';
}

/** Final stdout line of every lifecycle CLI. Logs go to stderr. */
export type Envelope =
  | { readonly contract: typeof LIFECYCLE_CONTRACT; readonly ok: true; readonly result: unknown }
  | {
      readonly contract: typeof LIFECYCLE_CONTRACT;
      readonly ok: false;
      readonly error: { readonly kind: ExitKind; readonly code: string; readonly message: string };
    };

export function okEnvelope(result: unknown): string {
  return JSON.stringify({ contract: LIFECYCLE_CONTRACT, ok: true, result });
}

export function errorEnvelope(error: CloudError): { line: string; exitCode: number } {
  const kind = exitKindFor(error.code);
  return {
    line: JSON.stringify({
      contract: LIFECYCLE_CONTRACT,
      ok: false,
      error: { kind, code: error.code, message: error.message },
    }),
    exitCode: ExitCode[kind],
  };
}

/** Reads the last non-empty stdout line. Anything else is a contract violation. */
export function parseEnvelope(stdout: string): Envelope | null {
  const line = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .at(-1);
  if (!line) return null;
  try {
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed['contract'] !== LIFECYCLE_CONTRACT || typeof parsed['ok'] !== 'boolean') return null;
    if (parsed['ok'] === true && 'result' in parsed) return parsed as Envelope;
    const error = parsed['error'] as Record<string, unknown> | undefined;
    if (
      parsed['ok'] === false &&
      error &&
      typeof error['kind'] === 'string' &&
      error['kind'] in ExitCode &&
      typeof error['code'] === 'string' &&
      typeof error['message'] === 'string'
    )
      return parsed as Envelope;
    return null;
  } catch {
    return null;
  }
}

const CLOUD_CODE_FOR_O11Y_KIND: Record<ExitKind, ErrorCode> = {
  ok: 'contract-violation',
  unexpected: 'o11y-failed',
  usage: 'contract-violation',
  precondition: 'o11y-rejected',
  lock: 'fenced',
  integrity: 'o11y-failed',
  approval: 'approval-required',
  recoveryRequired: 'o11y-recovery-required',
  timeout: 'o11y-timeout',
};

/** FK-003C's controller refuses production until its execution is enabled (exit 3, this code on stderr). */
export const CONTROLLER_PROD_PENDING = 'prod_execution_pending';

function lastLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .at(-1) ?? ''
  );
}

/**
 * Interprets one invocation of FK-003C's `scripts/o11y/controller`.
 *
 * Output format (differs from the lock CLIs on purpose; FK-003C implemented it first):
 * - exit 0: stdout carries exactly one JSON document, the result.
 * - exit != 0: the last stderr line is `{"error": <code>, "kind": <exit kind>, "message": <text>}`.
 *
 * The exit code and the stderr kind must agree. Anything else (no result,
 * unknown kind, a shell or SSM failure code) fails closed as a contract
 * violation, never as success. Exit 3 with `prod_execution_pending` means the
 * controller is not available for that environment yet: `o11y-unavailable`.
 */
export function interpretControllerResult(
  exitCode: number,
  stdout: string,
  stderr: string,
): unknown {
  if (exitCode === 0) {
    try {
      return JSON.parse(lastLine(stdout));
    } catch {
      throw fail(
        'contract-violation',
        'The observability controller exited 0 without a JSON result document.',
      );
    }
  }
  let parsed: { error?: unknown; kind?: unknown; message?: unknown };
  try {
    parsed = JSON.parse(lastLine(stderr));
  } catch {
    throw fail(
      'contract-violation',
      `The observability controller exited ${exitCode} without an error document.`,
    );
  }
  const kind = parsed.kind;
  if (typeof kind !== 'string' || !(kind in ExitCode) || ExitCode[kind as ExitKind] !== exitCode) {
    throw fail(
      'contract-violation',
      `The observability controller exit code ${exitCode} does not match its error kind.`,
    );
  }
  const code = typeof parsed.error === 'string' ? parsed.error : 'unknown';
  if (exitCode === ExitCode.precondition && code === CONTROLLER_PROD_PENDING) {
    throw fail(
      'o11y-unavailable',
      'The FK-003C observability controller is not enabled for this environment yet.',
    );
  }
  const message = typeof parsed.message === 'string' ? parsed.message.slice(0, 300) : '';
  throw new CloudError({
    code: CLOUD_CODE_FOR_O11Y_KIND[kind as ExitKind],
    message: `Observability ${code}: ${message}`,
  });
}

/** Reads that may be retried. Mutations are never re-sent blindly. */
export const RETRYABLE_O11Y_COMMANDS = new Set(['inspect', 'verify-manifest']);

/** Archive keys (manifests are write-once; assets are content addressed). */
export function manifestKey(environment: Environment, backupId: string): string {
  return `${ARCHIVE_PREFIX}/${environment}/manifests/${backupId}.json`;
}

export function manifestPrefix(environment: Environment): string {
  return `${ARCHIVE_PREFIX}/${environment}/manifests/`;
}

export interface ManifestAsset {
  readonly key: string;
  readonly version_id: string;
  readonly size: number;
}

export interface ParsedManifest extends O11yManifest {
  readonly assets: readonly ManifestAsset[];
  readonly completedAt: string;
}

/**
 * Validates the fields Cloud depends on in an FK-003C v1 manifest. Cloud does
 * not interpret telemetry content; it checks identity, completion, digest,
 * host binding, and asset references. Returns `verified: false` (never a
 * throw) for a manifest that is well-formed but not adoptable.
 */
export function parseManifestForCloud(
  text: string,
  environment: Environment,
): ParsedManifest | null {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (record === null || typeof record !== 'object') return null;
  if (record['manifest_version'] !== MANIFEST_VERSION) return null;
  if (record['environment'] !== environment) return null;
  const { manifest_sha256: claimed, ...body } = record;
  const digestOk = typeof claimed === 'string' && sha256(canonicalJson(body)) === claimed;
  const completion = record['completion'] as Record<string, unknown> | undefined;
  const complete =
    completion?.['state'] === 'complete' && completion['all_assets_verified'] === true;
  const host = (record['host'] ?? {}) as {
    instance_id?: unknown;
    volumes?: { id?: unknown; role?: unknown }[];
  };
  const instanceId = typeof host.instance_id === 'string' ? host.instance_id : '';
  const volumeIds = (Array.isArray(host.volumes) ? host.volumes : [])
    .map((v) => v.id)
    .filter((v): v is string => typeof v === 'string');
  const assets: ManifestAsset[] = [];
  const components = (record['components'] ?? {}) as Record<string, { archive?: ManifestAsset }>;
  for (const component of Object.values(components)) {
    if (component?.archive) assets.push(component.archive);
  }
  const inventories = (record['object_inventories'] ?? []) as { inventory?: ManifestAsset }[];
  for (const inventory of inventories) {
    if (inventory?.inventory) assets.push(inventory.inventory);
  }
  const validAssets =
    assets.length > 0 &&
    assets.every(
      (a) =>
        typeof a.key === 'string' &&
        a.key.startsWith(`${ARCHIVE_PREFIX}/${environment}/`) &&
        typeof a.version_id === 'string' &&
        a.version_id.length > 0 &&
        Number.isInteger(a.size),
    );
  const completedAt =
    typeof record['completed_at'] === 'string' ? (record['completed_at'] as string) : '';
  return {
    id: typeof record['backup_id'] === 'string' ? (record['backup_id'] as string) : '',
    operationId:
      typeof record['operation_id'] === 'string' ? (record['operation_id'] as string) : '',
    instanceId,
    volumeIds,
    complete: complete && record['kind'] === 'freeze' && completedAt !== '',
    verified: digestOk && complete && validAssets && instanceId !== '' && volumeIds.length > 0,
    assets,
    completedAt,
  };
}

/** The archived objects must still exist at the exact recorded version and size. */
export function assetsIntact(
  manifest: ParsedManifest,
  heads: ReadonlyMap<string, { readonly versionId: string; readonly size: number } | null>,
): boolean {
  return manifest.assets.every((asset) => {
    const head = heads.get(`${asset.key}#${asset.version_id}`);
    return head !== undefined && head !== null && head.size === asset.size;
  });
}

/**
 * A stopped host still matches a manifest only if it was not started and no
 * volume was (re)attached after the manifest completed.
 */
export function changedSince(
  completedAt: string,
  instanceLaunchTime: string | null,
  volumeAttachTimes: readonly string[],
): boolean {
  const done = Date.parse(completedAt);
  if (!Number.isFinite(done)) return true;
  const times = [instanceLaunchTime, ...volumeAttachTimes].filter(
    (t): t is string => typeof t === 'string',
  );
  return times.some((t) => {
    const at = Date.parse(t);
    return !Number.isFinite(at) || at > done;
  });
}

/**
 * Arguments of a nested freeze (after the `freeze` verb). The handle is the **parent** (Cloud) owner
 * handle; FK-003C derives the child operation `freeze-<parent operation>` and
 * makes a repeated call for the same parent return the same manifest.
 */
export function controllerFreezeArgs(
  environment: Environment,
  owner: { operation_id: string; execution_id: string; fencing_generation: number },
): string[] {
  return [
    '--env',
    environment,
    '--operation-id',
    owner.operation_id,
    '--execution-id',
    owner.execution_id,
    '--fencing-generation',
    String(owner.fencing_generation),
    '--json',
  ];
}
