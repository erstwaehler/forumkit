import { Data } from 'effect';

export type Environment = 'dev' | 'prod';
export type Mode = 'dead' | 'slim' | 'live';
export type Root = 'app-persistent' | 'app-runtime' | 'o11y-persistent' | 'o11y-runtime';
export type HostState = 'absent' | 'stopped' | 'running';

export const ENVIRONMENTS: readonly Environment[] = ['dev', 'prod'];
export const MODES: readonly Mode[] = ['dead', 'slim', 'live'];
export const REGION = 'eu-central-1';

export function parseEnvironment(value: string | undefined): Environment {
  if (value === 'dev' || value === 'prod') return value;
  throw new CloudError({ code: 'usage', message: 'Environment must be dev or prod.' });
}

export function parseMode(value: string | undefined): Mode {
  if (value === 'dead' || value === 'slim' || value === 'live') return value;
  throw new CloudError({ code: 'usage', message: 'Mode must be dead, slim, or live.' });
}

export type ErrorCode =
  | 'usage'
  | 'config'
  | 'wrong-account'
  | 'wrong-region'
  | 'wrong-role'
  | 'dirty-source'
  | 'lock-held'
  | 'lock-held-by-prior-execution'
  | 'fenced'
  | 'stale-lock-unproven'
  | 'precondition-failed'
  | 'not-found'
  | 'policy-violation'
  | 'approval-required'
  | 'approval-invalid'
  | 'plan-mismatch'
  | 'tofu-failed'
  | 'aws-failed'
  | 'health-failed'
  | 'drain-timeout'
  | 'o11y-rejected'
  | 'o11y-failed'
  | 'o11y-unavailable'
  | 'o11y-recovery-required'
  | 'o11y-timeout'
  | 'contract-violation'
  | 'invariant-failed'
  | 'operation-conflict'
  | 'rollback-only'
  | 'interrupted';

/** One error type with a stable code. Messages never include secret values. */
export class CloudError extends Data.TaggedError('CloudError')<{
  readonly code: ErrorCode;
  readonly message: string;
}> {}

export function fail(code: ErrorCode, message: string): CloudError {
  return new CloudError({ code, message });
}

/** Owner handle passed to nested work (for example an O11y freeze). */
export interface OwnerHandle {
  readonly operation_id: string;
  readonly execution_id: string;
  readonly fencing_generation: number;
}
