/**
 * Invitation, participant, scanner and Info Point server functions. The event
 * and the person are always derived from the server-side session cookie of the
 * respective role, never from input.
 */
import { createServerFn } from '@tanstack/react-start';
import { getCookie, getRequest } from '@tanstack/react-start/server';
import { Effect, Schema } from 'effect';
import QRCode from 'qrcode';
import * as I from '../domain/inputs';
import { getAuth } from '../server/auth.server';
import { getConfig } from '../server/config.server';
import {
  ACCESS_COOKIE,
  decode,
  participantActor,
  rateLimit,
  staffActor,
} from '../server/context.server';
import { leaveAccess, redeemAccess } from '../server/handlers.server';
import { runAction } from '../server/runtime.server';
import { AccessService } from '../server/services/access.server';
import { AdmissionService } from '../server/services/admission.server';
import { PreferenceService } from '../server/services/preferences.server';
import { EventService } from '../server/services/structure.server';

const typed =
  <T>() =>
  (data: T) =>
    data;

/* ---------- entry ---------- */

/** Which role views this browser currently has a valid session for. */
export const getRoles = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.gen(function* () {
      const organizer = yield* Effect.tryPromise({
        try: () => getAuth().api.getSession({ headers: getRequest().headers }),
        catch: () => null,
      }).pipe(
        Effect.map((s) => s !== null),
        Effect.orElseSucceed(() => false),
      );
      const has = (
        kind: 'participant' | 'scanner' | 'infopoint',
      ): Effect.Effect<boolean, never, AccessService> => {
        const token = getCookie(ACCESS_COOKIE[kind]);
        if (!token || token.length > 100) return Effect.succeed(false);
        return AccessService.use(
          (s): Effect.Effect<unknown> =>
            kind === 'participant' ? s.resolveParticipant(token) : s.resolveStaff(kind, token),
        ).pipe(Effect.map((a) => a !== null));
      };
      return {
        organizer,
        participant: yield* has('participant'),
        scanner: yield* has('scanner'),
        infopoint: yield* has('infopoint'),
      };
    }),
  ),
);

/** Link or typed code → session for the invitation's role. */
export const redeemInvitation = createServerFn({ method: 'POST' })
  .validator(typed<{ code: string; expect?: 'participant' | 'scanner' | 'infopoint' }>())
  .handler(({ data }) => redeemAccess(data));

/* ---------- participant ---------- */

export const leaveParticipant = createServerFn({ method: 'POST' }).handler(() =>
  leaveAccess('participant'),
);

export const getParticipantHome = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.flatMap(participantActor, (actor) => PreferenceService.use((s) => s.view(actor))),
  ),
);

export const submitPreferences = createServerFn({ method: 'POST' })
  .validator(typed<{ topicIds: ReadonlyArray<string>; expectedRevision: number }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* participantActor;
        yield* rateLimit('preferences', 20, 60_000, actor.sessionId);
        const input = yield* decode(I.PreferencesInput, data);
        return yield* PreferenceService.use((s) =>
          s.submit(actor, input.topicIds, input.expectedRevision),
        );
      }),
    ),
  );

export const getSchedule = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.flatMap(participantActor, (actor) => AdmissionService.use((s) => s.schedule(actor))),
  ),
);

export const getPass = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.gen(function* () {
      const actor = yield* participantActor;
      const pass = yield* AdmissionService.use((s) => s.pass(actor, getConfig().ticketSecret));
      const svg = pass.qrPayload
        ? yield* Effect.promise(() =>
            QRCode.toString(pass.qrPayload ?? '', {
              type: 'svg',
              errorCorrectionLevel: 'M',
              margin: 2,
            }),
          )
        : null;
      return { ...pass, svg };
    }),
  ),
);

/* ---------- scanner ---------- */

export const leaveScanner = createServerFn({ method: 'POST' }).handler(() =>
  leaveAccess('scanner'),
);

const staffContext = (kind: 'scanner' | 'infopoint') =>
  Effect.gen(function* () {
    const actor = yield* staffActor(kind);
    const event = (yield* EventService.use((s) => s.structure(actor.eventId))).event;
    return {
      eventName: event.name,
      phase: event.phase,
      label: actor.label,
      collectNames: event.collectNames,
    };
  });

export const getScannerContext = createServerFn({ method: 'GET' }).handler(() =>
  runAction(staffContext('scanner')),
);

export const scanTicket = createServerFn({ method: 'POST' })
  .validator(typed<{ code: string; method: 'qr' | 'manual' }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* staffActor('scanner');
        yield* rateLimit('scan', 120, 60_000, actor.sessionId);
        const input = yield* decode(I.ScanInput, data);
        return yield* AdmissionService.use((s) => s.scan(actor, input.code, input.method));
      }),
    ),
  );

/* ---------- Info Point ---------- */

export const leaveInfopoint = createServerFn({ method: 'POST' }).handler(() =>
  leaveAccess('infopoint'),
);

export const getInfopointContext = createServerFn({ method: 'GET' }).handler(() =>
  runAction(staffContext('infopoint')),
);

export const infopointSearch = createServerFn({ method: 'GET' })
  .validator(typed<{ mode: 'ref' | 'school' | 'name'; query: string }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* staffActor('infopoint');
        yield* rateLimit('infopoint', 120, 60_000, actor.sessionId);
        const input = yield* decode(I.InfoLookupInput, data);
        return yield* AdmissionService.use((s) => s.infoSearch(actor, input.mode, input.query));
      }),
    ),
  );

const InfoDetailInput = Schema.Struct({ participantId: I.Uuid });

export const infopointDetail = createServerFn({ method: 'GET' })
  .validator(typed<{ participantId: string }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* staffActor('infopoint');
        const input = yield* decode(InfoDetailInput, data);
        return yield* AdmissionService.use((s) => s.infoDetail(actor, input.participantId));
      }),
    ),
  );
