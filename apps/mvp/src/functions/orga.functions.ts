/**
 * Organizer server functions. Each handler authenticates via Better Auth,
 * re-checks event membership on the server and validates input with Schema.
 */
import { createServerFn } from '@tanstack/react-start';
import { setCookie } from '@tanstack/react-start/server';
import { Effect, type Schema } from 'effect';
import * as I from '../domain/inputs';
import { getConfig } from '../server/config.server';
import {
  cookieOptions,
  currentOrganizer,
  decode,
  EVENT_COOKIE,
  organizerContext,
  organizerFor,
} from '../server/context.server';
import { admissionAction, structureMutation } from '../server/handlers.server';
import { runAction } from '../server/runtime.server';
import { AccessService } from '../server/services/access.server';
import { AdmissionService } from '../server/services/admission.server';
import { AllocationService } from '../server/services/allocation.server';
import { PreferenceService } from '../server/services/preferences.server';
import { RosterService } from '../server/services/roster.server';
import { EventService } from '../server/services/structure.server';

type In<S extends Schema.Top> = Schema.Schema.Type<S>;
const typed =
  <T>() =>
  (data: T) =>
    data;

/* ---------- context & event ---------- */

export const getOrgaContext = createServerFn({ method: 'GET' }).handler(() =>
  runAction(organizerContext),
);

export const selectEvent = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.SelectEventInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.SelectEventInput, data);
        yield* organizerFor(input.eventId);
        setCookie(EVENT_COOKIE, input.eventId, cookieOptions(60 * 60 * 24 * 30));
        return input.eventId;
      }),
    ),
  );

export const createEvent = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.CreateEventInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.CreateEventInput, data);
        const ctx = yield* organizerContext;
        const event = yield* EventService.use((s) => s.createEvent(ctx.user.id, input));
        setCookie(EVENT_COOKIE, event.id, cookieOptions(60 * 60 * 24 * 30));
        return event;
      }),
    ),
  );

export const getOverview = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.gen(function* () {
      const actor = yield* currentOrganizer;
      const overview = yield* EventService.use((s) => s.overview(actor.eventId));
      const stats = yield* PreferenceService.use((s) => s.stats(actor.eventId));
      return { overview, stats };
    }),
  ),
);

export const getStructure = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.flatMap(currentOrganizer, (actor) =>
      EventService.use((s) => s.structure(actor.eventId)),
    ),
  ),
);

export const updateEvent = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.UpdateEventInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.UpdateEventInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* EventService.use((s) => s.updateEvent(actor, input));
      }),
    ),
  );

export const setPhase = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.PhaseInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.PhaseInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* EventService.use((s) => s.setPhase(actor, input));
      }),
    ),
  );

export const saveSchool = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.SchoolInput>>())
  .handler(({ data }) => structureMutation(I.SchoolInput, data, (s, a, i) => s.saveSchool(a, i)));

export const saveRoom = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RoomInput>>())
  .handler(({ data }) => structureMutation(I.RoomInput, data, (s, a, i) => s.saveRoom(a, i)));

export const saveSlot = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.SlotInput>>())
  .handler(({ data }) => structureMutation(I.SlotInput, data, (s, a, i) => s.saveSlot(a, i)));

export const saveTopic = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.TopicInput>>())
  .handler(({ data }) => structureMutation(I.TopicInput, data, (s, a, i) => s.saveTopic(a, i)));

export const saveSession = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.SessionInput>>())
  .handler(({ data }) => structureMutation(I.SessionInput, data, (s, a, i) => s.saveSession(a, i)));

export const deleteEntity = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.DeleteInput>>())
  .handler(({ data }) => structureMutation(I.DeleteInput, data, (s, a, i) => s.deleteEntity(a, i)));

/* ---------- roster & invitations ---------- */

export const listParticipants = createServerFn({ method: 'GET' })
  .validator(typed<{ search: string; offset: number }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* currentOrganizer;
        const input = yield* decode(I.ParticipantListInput, { ...data, eventId: actor.eventId });
        const page = yield* RosterService.use((s) =>
          s.list(actor.eventId, input.search, input.offset),
        );
        const structure = yield* EventService.use((s) => s.structure(actor.eventId));
        return { page, event: structure.event, schools: structure.schools };
      }),
    ),
  );

export const previewImport = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.CsvInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.CsvInput, data);
        yield* organizerFor(input.eventId);
        return yield* RosterService.use((s) => s.preview(input.eventId, input.csv));
      }),
    ),
  );

export const commitImport = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.CsvInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.CsvInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* RosterService.use((s) => s.commit(actor, input.csv));
      }),
    ),
  );

export const generateParticipants = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.SyntheticInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.SyntheticInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* RosterService.use((s) => s.generate(actor, input.perSchool));
      }),
    ),
  );

/** Codes are returned exactly once, to the issuing organizer; only digests are stored. */
export const issueInvites = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.IssueInvitesInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.IssueInvitesInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* AccessService.use((s) =>
          s.issueParticipantInvites(actor, input.participantIds),
        );
      }),
    ),
  );

export const revokeInvitation = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RevokeInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.RevokeInput, data);
        const actor = yield* organizerFor(input.eventId);
        yield* AccessService.use((s) => s.revokeInvitation(actor, input.invitationId));
        return true;
      }),
    ),
  );

export const issueScannerInvite = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ScannerInviteInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.ScannerInviteInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* AccessService.use((s) => s.issueScannerInvite(actor, input.label));
      }),
    ),
  );

/* ---------- allocation ---------- */

export const getAllocation = createServerFn({ method: 'GET' })
  .validator(typed<{ runId: string | null }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* currentOrganizer;
        const overview = yield* EventService.use((s) => s.overview(actor.eventId));
        const stats = yield* PreferenceService.use((s) => s.stats(actor.eventId));
        const runs = yield* AllocationService.use((s) => s.runs(actor.eventId));
        const selected = runs.find((r) => r.id === data.runId) ?? runs[0];
        const detail = selected
          ? yield* AllocationService.use((s) => s.detail(actor.eventId, selected.id))
          : null;
        return { event: overview.event, stats, runs, detail };
      }),
    ),
  );

export const generateRun = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.GenerateInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.GenerateInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* AllocationService.use((s) => s.generate(actor, input.seed));
      }),
    ),
  );

export const getParticipantPlan = createServerFn({ method: 'GET' })
  .validator(typed<{ runId: string; ref: string }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* currentOrganizer;
        const input = yield* decode(I.ParticipantRefInput, {
          eventId: actor.eventId,
          ref: data.ref,
        });
        const run = yield* decode(I.RunInput, { eventId: actor.eventId, runId: data.runId });
        return yield* AllocationService.use((s) =>
          s.participantPlan(actor.eventId, run.runId, input.ref),
        );
      }),
    ),
  );

export const moveAssignment = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.MoveInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.MoveInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* AllocationService.use((s) => s.move(actor, input));
      }),
    ),
  );

export const publishRun = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RunRevisionInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.RunRevisionInput, data);
        const actor = yield* organizerFor(input.eventId);
        yield* AllocationService.use((s) => s.publish(actor, input.runId, input.revision));
        return true;
      }),
    ),
  );

export const copyRun = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RunInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.RunInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* AllocationService.use((s) => s.copy(actor, input.runId));
      }),
    ),
  );

export const deleteRun = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RunInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.RunInput, data);
        const actor = yield* organizerFor(input.eventId);
        yield* AllocationService.use((s) => s.remove(actor, input.runId));
        return true;
      }),
    ),
  );

export const exportRun = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RunInput> & { kind: 'sessions' | 'summary' }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.RunInput, { eventId: data.eventId, runId: data.runId });
        yield* organizerFor(input.eventId);
        const kind = data.kind === 'summary' ? 'summary' : 'sessions';
        return yield* AllocationService.use((s) => s.exportCsv(input.eventId, input.runId, kind));
      }),
    ),
  );

/* ---------- admission ---------- */

export const getAdmission = createServerFn({ method: 'GET' }).handler(() =>
  runAction(
    Effect.gen(function* () {
      const actor = yield* currentOrganizer;
      const overview = yield* EventService.use((s) => s.overview(actor.eventId));
      const admission = yield* AdmissionService.use((s) => s.overview(actor.eventId));
      const scanners = yield* AccessService.use((s) => s.listScannerInvites(actor.eventId));
      return {
        event: overview.event,
        admission,
        scanners,
        scanUrl: `${getConfig().baseUrl.origin}/scan`,
      };
    }),
  ),
);

export const lookupAdmission = createServerFn({ method: 'GET' })
  .validator(typed<{ ref: string }>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const actor = yield* currentOrganizer;
        const input = yield* decode(I.ParticipantRefInput, {
          eventId: actor.eventId,
          ref: data.ref,
        });
        return yield* AdmissionService.use((s) => s.lookup(actor.eventId, input.ref));
      }),
    ),
  );

export const grantReentry = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ParticipantRefInput>>())
  .handler(({ data }) => admissionAction('reentry', data));

export const revokeTicket = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ParticipantRefInput>>())
  .handler(({ data }) => admissionAction('revoke', data));

export const admitManually = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ParticipantRefInput>>())
  .handler(({ data }) => admissionAction('admit', data));
