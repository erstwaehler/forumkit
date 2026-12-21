/** Shared server-only handler bodies used by top-level server functions. */
import { getCookie } from '@tanstack/react-start/server';
import { Effect, type Schema } from 'effect';
import type { DomainError } from '../domain/errors';
import * as I from '../domain/inputs';
import {
  ACCESS_COOKIE,
  clearAccessCookie,
  decode,
  organizerFor,
  rateLimit,
  setAccessCookie,
} from './context.server';
import { runAction } from './runtime.server';
import { type AccessKind, AccessService } from './services/access.server';
import { AdmissionService } from './services/admission.server';
import { EventService, type OrganizerActor } from './services/structure.server';

export const structureMutation = <S extends Schema.Top>(
  schema: S,
  data: unknown,
  apply: (
    service: EventService['Service'],
    actor: OrganizerActor,
    input: S['Type'],
  ) => Effect.Effect<void, DomainError>,
) =>
  runAction(
    Effect.gen(function* () {
      const input = (yield* decode(schema, data)) as S['Type'] & { eventId: string };
      const actor = yield* organizerFor(input.eventId);
      yield* EventService.use((s) => apply(s, actor, input));
      return true;
    }),
  );

export const admissionAction = (kind: 'reentry' | 'revoke' | 'admit', data: unknown) =>
  runAction(
    Effect.gen(function* () {
      const input = yield* decode(I.ParticipantRefInput, data);
      const actor = yield* organizerFor(input.eventId);
      if (kind === 'reentry') {
        yield* AdmissionService.use((s) => s.grantReentry(actor, input.ref));
        return true as const;
      }
      if (kind === 'revoke') {
        yield* AdmissionService.use((s) => s.revokeTicket(actor, input.ref));
        return true as const;
      }
      return yield* AdmissionService.use((s) => s.admitManually(actor, input.ref));
    }),
  );

/**
 * Exchanges an invitation token (from a link or typed) for a session cookie of
 * the invitation's kind. Unknown, revoked, expired and exhausted tokens fail
 * with the same generic message.
 */
export const redeemAccess = (data: unknown) =>
  runAction(
    Effect.gen(function* () {
      yield* rateLimit('redeem', 30, 60_000);
      const input = yield* decode(I.RedeemInput, data);
      const { token, kind } = yield* AccessService.use((s) => s.redeem(input.code, input.expect));
      setAccessCookie(kind, token);
      return { kind };
    }),
  );

export const leaveAccess = (kind: AccessKind) =>
  runAction(
    Effect.gen(function* () {
      const token = getCookie(ACCESS_COOKIE[kind]);
      if (token && token.length <= 100) yield* AccessService.use((s) => s.endSession(token));
      clearAccessCookie(kind);
      return true;
    }),
  );
