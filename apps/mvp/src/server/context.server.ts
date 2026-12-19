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
  type AccessKind,
  AccessService,
  type ParticipantActor,
  SESSION_TTL_HOURS,
  type StaffActor,
} from './services/access.server';
import {
  type EventSummaryDto,
  MembershipService,
  type OrganizationDto,
} from './services/membership.server';
import type { OrganizerActor } from './services/structure.server';

export const ACCESS_COOKIE: Record<AccessKind, string> = {
  participant: 'fk-mvp-participant',
  scanner: 'fk-mvp-scanner',
  infopoint: 'fk-mvp-infopoint',
};

export function cookieOptions(maxAgeSeconds: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: getConfig().baseUrl.protocol === 'https:',
    path: '/',
    maxAge: maxAgeSeconds,
  };
}

export function setAccessCookie(kind: AccessKind, token: string) {
  setCookie(ACCESS_COOKIE[kind], token, cookieOptions(SESSION_TTL_HOURS[kind] * 3600));
}

export function clearAccessCookie(kind: AccessKind) {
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

export interface OrganizerSession {
  readonly user: { readonly id: string; readonly name: string; readonly email: string };
  readonly organizations: ReadonlyArray<OrganizationDto>;
  readonly events: ReadonlyArray<EventSummaryDto>;
}

const sessionUser = Effect.tryPromise({
  try: () => getAuth().api.getSession({ headers: getRequest().headers }),
  catch: () => fail.unauthenticated(),
}).pipe(
  Effect.flatMap((session) =>
    session ? Effect.succeed(session.user) : Effect.fail(fail.unauthenticated()),
  ),
);

/** Signed-in organizer with the organizations and events they may access. */
export const organizerSession = Effect.gen(function* () {
  const user = yield* sessionUser;
  const organizations = yield* MembershipService.use((s) => s.organizations(user.id));
  const events = yield* MembershipService.use((s) => s.events(user.id));
  return {
    user: { id: user.id, name: user.name, email: user.email },
    organizations,
    events,
  } satisfies OrganizerSession;
});

/** The signed-in user's id, or unauthenticated. */
export const organizerUserId = Effect.map(sessionUser, (u) => u.id);

/**
 * Organizer actor for an explicitly named event. Access is re-checked on the
 * server for every call. Writes are refused for archived events. Unknown and
 * inaccessible events fail identically (no existence leak).
 */
export const organizerFor = (eventId: string, options: { readonly write?: boolean } = {}) =>
  Effect.gen(function* () {
    const user = yield* sessionUser;
    const events = yield* MembershipService.use((s) => s.events(user.id));
    const event = events.find((e) => e.id === eventId);
    if (!event) return yield* Effect.fail(fail.forbidden());
    if (options.write !== false && event.archived) {
      return yield* Effect.fail(
        fail.phase('Die Veranstaltung ist archiviert und kann nur gelesen werden.'),
      );
    }
    return {
      kind: 'organizer',
      userId: user.id,
      eventId,
      role: event.role,
    } satisfies OrganizerActor;
  });

/** Read access (archived events included). */
export const organizerReads = (eventId: string) => organizerFor(eventId, { write: false });

export const participantActor: Effect.Effect<ParticipantActor, DomainError, AccessService> =
  Effect.gen(function* () {
    const token = getCookie(ACCESS_COOKIE.participant);
    if (!token || token.length > 100) return yield* Effect.fail(fail.unauthenticated());
    const actor = yield* AccessService.use((s) => s.resolveParticipant(token));
    if (!actor) return yield* Effect.fail(fail.unauthenticated());
    return actor;
  });

/** Scanner or Info Point actor from its own access cookie. */
export const staffActor = (
  kind: 'scanner' | 'infopoint',
): Effect.Effect<StaffActor, DomainError, AccessService> =>
  Effect.gen(function* () {
    const token = getCookie(ACCESS_COOKIE[kind]);
    if (!token || token.length > 100) return yield* Effect.fail(fail.unauthenticated());
    const actor = yield* AccessService.use((s) => s.resolveStaff(kind, token));
    if (!actor) return yield* Effect.fail(fail.unauthenticated());
    return actor;
  });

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
