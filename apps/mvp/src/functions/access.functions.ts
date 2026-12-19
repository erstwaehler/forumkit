/**
 * Participant and scanner server functions. The participant id and event are
 * always derived from the server-side session cookie, never from input.
 */
import { createServerFn } from '@tanstack/react-start';
import { Effect } from 'effect';
import QRCode from 'qrcode';
import * as I from '../domain/inputs';
import { getConfig } from '../server/config.server';
import { decode, participantActor, rateLimit, scannerActor } from '../server/context.server';
import { leaveAccess, redeemAccess } from '../server/handlers.server';
import { runAction } from '../server/runtime.server';
import { AdmissionService } from '../server/services/admission.server';
import { PreferenceService } from '../server/services/preferences.server';
import { EventService } from '../server/services/structure.server';

const typed =
  <T>() =>
  (data: T) =>
    data;

/* ---------- participant ---------- */

export const redeemParticipant = createServerFn({ method: 'POST' })
  .validator(typed<{ code: string }>())
  .handler(({ data }) => redeemAccess('participant', data));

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

export const redeemScanner = createServerFn({ method: 'POST' })
  .validator(typed<{ code: string }>())
  .handler(({ data }) => redeemAccess('scanner', data));

export const leaveScanner = createServerFn({ method: 'POST' }).handler(() =>
  leaveAccess('scanner'),
);

export const getScannerContext = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.gen(function* () {
      const actor = yield* scannerActor;
      const event = (yield* EventService.use((s) => s.structure(actor.eventId))).event;
      return { eventName: event.name, phase: event.phase, label: actor.label };
    }),
  ),
);

export const scanTicket = createServerFn({ method: 'POST' })
  .validator(typed<{ code: string; method: 'qr' | 'manual' }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* scannerActor;
        yield* rateLimit('scan', 120, 60_000, actor.sessionId);
        const input = yield* decode(I.ScanInput, data);
        return yield* AdmissionService.use((s) => s.scan(actor, input.code, input.method));
      }),
    ),
  );
