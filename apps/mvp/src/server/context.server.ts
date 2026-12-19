/**
 * Request-scoped authorization. Every server function resolves its actor here
 * from server-side state (Better Auth session or hashed access cookie); client
 * input never decides who the caller is.
 */
import { deleteCookie, getCookie, getRequest, setCookie } from '@tanstack/react-start/server';
import { Effect, Schema } from 'effect';
import { type DomainError, fail } from '../domain/errors';
import { getAuth } from './auth.server';
import { getConfig } from './config.server';
import {
  AccessService,
  type ParticipantActor,
  type ScannerActor,
  SESSION_TTL_HOURS,
} from './services/access.server';
import { EventService, type OrganizerActor } from './services/structure.server';

export const EVENT_COOKIE = 'fk-mvp-event';
export const ACCESS_COOKIE = {
  participant: 'fk-mvp-participant',
  scanner: 'fk-mvp-scanner',
} as const;

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: getConfig().baseUrl.protocol === 'https:',
    path: '/',
    maxAge: maxAgeSeconds,
  };
}

export function setAccessCookie(kind: 'participant' | 'scanner', token: string) {
  setCookie(ACCESS_COOKIE[kind], token, cookieOptions(SESSION_TTL_HOURS[kind] * 3600));
}

export function clearAccessCookie(kind: 'participant' | 'scanner') {
  deleteCookie(ACCESS_COOKIE[kind], cookieOptions(0));
}

/** Decodes untrusted input with Effect Schema and a German, field-level message. */
export const decode = <S extends Schema.Constraint>(schema: S, data: unknown) =>
  Schema.decodeUnknownEffect(schema)(data).pipe(
    Effect.mapError((error) => {
      const field = /at \["([^"\]]+)"/.exec(String(error.message))?.[1];
      return fail.invalid(field ? `Ungültige Eingabe im Feld „${field}“.` : 'Ungültige Eingabe.');
    }),
  ) as Effect.Effect<S['Type'], DomainError, never>;

export interface OrganizerContext {
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
  readonly events: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly phase: string;
    readonly startsOn: string;
  }>;
  readonly eventId: string | null;
}

const sessionUser = Effect.tryPromise({
  try: () => getAuth().api.getSession({ headers: getRequest().headers }),
  catch: () => fail.unauthenticated(),
}).pipe(
  Effect.flatMap((session) =>
    session ? Effect.succeed(session.user) : Effect.fail(fail.unauthenticated()),
  ),
);

/** Current organizer and selected event (cookie, validated against memberships). */
export const organizerContext = Effect.gen(function* () {
  const user = yield* sessionUser;
  const events = yield* EventService.use((s) => s.listForUser(user.id));
  const preferred = getCookie(EVENT_COOKIE);
  const eventId = events.find((e) => e.id === preferred)?.id ?? events[0]?.id ?? null;
  return {
    user: { id: user.id, name: user.name, email: user.email },
    events,
    eventId,
  } satisfies OrganizerContext;
});

/** Organizer actor for the selected event; fails when no event is available. */
export const currentOrganizer = Effect.gen(function* () {
  const ctx = yield* organizerContext;
  if (!ctx.eventId) return yield* Effect.fail(fail.notFound('Veranstaltung'));
  return { kind: 'organizer', userId: ctx.user.id, eventId: ctx.eventId } satisfies OrganizerActor;
});

/** Organizer actor for an explicitly named event: membership is re-checked server-side. */
export const organizerFor = (eventId: string) =>
  Effect.gen(function* () {
    const user = yield* sessionUser;
    const member = yield* EventService.use((s) => s.isOrganizer(user.id, eventId));
    if (!member) return yield* Effect.fail(fail.forbidden());
    return { kind: 'organizer', userId: user.id, eventId } satisfies OrganizerActor;
  });

export const participantActor: Effect.Effect<ParticipantActor, DomainError, AccessService> =
  Effect.gen(function* () {
    const token = getCookie(ACCESS_COOKIE.participant);
    if (!token || token.length > 100) return yield* Effect.fail(fail.unauthenticated());
    const actor = yield* AccessService.use((s) => s.resolveParticipant(token));
    if (!actor) return yield* Effect.fail(fail.unauthenticated());
    return actor;
  });

export const scannerActor: Effect.Effect<ScannerActor, DomainError, AccessService> = Effect.gen(
  function* () {
    const token = getCookie(ACCESS_COOKIE.scanner);
    if (!token || token.length > 100) return yield* Effect.fail(fail.unauthenticated());
    const actor = yield* AccessService.use((s) => s.resolveScanner(token));
    if (!actor) return yield* Effect.fail(fail.unauthenticated());
    return actor;
  },
);

/**
 * In-memory fixed-window limiter (single-process demo). Keys never contain
 * codes or tokens. Without a trusted proxy all anonymous callers share the
 * "local" key, which is conservative for a loopback demo.
 */
const windows = new Map<string, { start: number; count: number }>();

export const rateLimit = (bucket: string, max: number, windowMs: number, key = 'local') =>
  Effect.suspend(() => {
    const now = Date.now();
    const id = `${bucket}:${key}`;
    const entry = windows.get(id);
    if (!entry || now - entry.start >= windowMs) {
      windows.set(id, { start: now, count: 1 });
      if (windows.size > 10_000) windows.clear();
      return Effect.void;
    }
    entry.count++;
    return entry.count > max ? Effect.fail(fail.rateLimited()) : Effect.void;
  });
