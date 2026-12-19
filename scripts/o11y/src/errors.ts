import { Data } from 'effect';

/**
 * Lifecycle exit codes. These are the contract with the cloud controller (FK-003A); keep them stable
 * and documented in infrastructure/observability/host/CONTRACT.md.
 */
export const ExitCode = {
  ok: 0,
  unexpected: 1,
  usage: 2,
  /** A precondition refused the operation before any destructive step (wrong env, state exists, ...). */
  precondition: 3,
  /** The mutation lock is held, or this execution has been fenced out. */
  lock: 4,
  /** Integrity/compatibility verification failed. Nothing destructive was done. */
  integrity: 5,
  /** A protected approval reference is missing or invalid. */
  approval: 6,
  /** Recovery did not complete. Intake stays closed and the lock stays held. */
  recoveryRequired: 7,
  /** A bounded wait (drain, readiness, stop) timed out. */
  timeout: 9,
} as const;

export type ExitCodeName = keyof typeof ExitCode;

export class O11yError extends Data.TaggedError('O11yError')<{
  readonly kind: ExitCodeName;
  readonly message: string;
  /** Machine-readable reason, safe to log. Never include telemetry content or secrets. */
  readonly code: string;
}> {
  get exitCode(): number {
    return ExitCode[this.kind];
  }
}

export const fail = (kind: ExitCodeName, code: string, message: string): O11yError =>
  new O11yError({ kind, code, message });

/** Replace anything that looks like a credential or URL userinfo before it reaches a log or error. */
export function redact(text: string): string {
  return text
    .replace(/(authorization:?\s*bearer\s+)[^\s"']+/gi, '$1[redacted]')
    .replace(
      /(token|password|secret|credential)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      '$1$2[redacted]',
    )
    .replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1[redacted]@')
    .replace(/AKIA[0-9A-Z]{16}/g, '[redacted-key-id]');
}
