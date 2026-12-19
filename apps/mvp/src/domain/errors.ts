/**
 * Typed domain errors. `message` is a German, user-safe text that never
 * contains participant data, credentials or internal details.
 */
import { Data } from 'effect';

export type ErrorCode =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'invalid_input'
  | 'conflict'
  | 'stale'
  | 'invalid_phase'
  | 'rate_limited'
  | 'unavailable';

export class DomainError extends Data.TaggedError('DomainError')<{
  readonly code: ErrorCode;
  readonly message: string;
  readonly issues?: ReadonlyArray<{ readonly line?: number; readonly message: string }>;
}> {}

export const fail = {
  unauthenticated: () =>
    new DomainError({ code: 'unauthenticated', message: 'Bitte melde dich an, um fortzufahren.' }),
  forbidden: () =>
    new DomainError({ code: 'forbidden', message: 'Für diese Aktion fehlt die Berechtigung.' }),
  notFound: (what = 'Eintrag') =>
    new DomainError({ code: 'not_found', message: `${what} wurde nicht gefunden.` }),
  invalid: (message: string, issues?: DomainError['issues']) =>
    new DomainError({ code: 'invalid_input', message, ...(issues ? { issues } : {}) }),
  conflict: (message: string) => new DomainError({ code: 'conflict', message }),
  stale: () =>
    new DomainError({
      code: 'stale',
      message:
        'Die Daten wurden inzwischen geändert. Bitte lade die Seite neu und versuche es erneut.',
    }),
  phase: (message: string) => new DomainError({ code: 'invalid_phase', message }),
  rateLimited: () =>
    new DomainError({
      code: 'rate_limited',
      message: 'Zu viele Versuche. Bitte warte einen Moment und versuche es erneut.',
    }),
};

/** Serializable result envelope returned by every server function. */
export type ActionResult<A> =
  | { readonly ok: true; readonly data: A }
  | {
      readonly ok: false;
      readonly code: ErrorCode;
      readonly message: string;
      readonly issues?: ReadonlyArray<{ readonly line?: number; readonly message: string }>;
    };
