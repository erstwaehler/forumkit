/**
 * Organizer server functions. Each handler authenticates via Better Auth,
 * re-checks access to the named event on the server (organization owner or
 * event member) and validates input with Schema. Reads use `organizerReads`
 * (archived events stay readable); writes use `organizerFor`, which refuses
 * archived events.
 */
import { createServerFn } from '@tanstack/react-start';
import { Effect, Schema } from 'effect';
import { invitationLink } from '../domain/codes';
import { toCsv } from '../domain/csv';
import * as I from '../domain/inputs';
import { getConfig } from '../server/config.server';
import {
  decode,
  organizerFor,
  organizerReads,
  organizerSession,
  organizerUserId,
  rateLimit,
} from '../server/context.server';
import { admissionAction, structureMutation } from '../server/handlers.server';
import { runAction } from '../server/runtime.server';
import { AccessService } from '../server/services/access.server';
import { AdmissionService } from '../server/services/admission.server';
import { AllocationService } from '../server/services/allocation.server';
import { MembershipService } from '../server/services/membership.server';
import { PreferenceService } from '../server/services/preferences.server';
import { RosterService } from '../server/services/roster.server';
import { EventService } from '../server/services/structure.server';

type In<S extends Schema.Top> = Schema.Schema.Type<S>;
const typed =
  <T>() =>
  (data: T) =>
    data;
const origin = () => getConfig().baseUrl.origin;

/* ---------- session, events, team ---------- */

export const getOrgaSession = createServerFn({ method: 'GET' }).handler(() =>
  runAction(organizerSession),
);

/** Session plus the event addressed by its slug (not found when not accessible). */
export const getEventContext = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.EventSlugInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.EventSlugInput, data);
        const session = yield* organizerSession;
        const event = yield* MembershipService.use((s) =>
          s.eventBySlug(session.user.id, input.slug),
        );
        return { ...session, event };
      }),
    ),
  );

export const createEvent = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.CreateEventInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.CreateEventInput, data);
        const userId = yield* organizerUserId;
        return yield* MembershipService.use((s) => s.createEvent(userId, input));
      }),
    ),
  );

export const setEventArchived = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ArchiveEventInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.ArchiveEventInput, data);
        const actor = yield* organizerReads(input.eventId);
        yield* MembershipService.use((s) => s.setArchived(actor, input.version, input.archived));
        return true;
      }),
    ),
  );

export const deleteEvent = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.DeleteEventInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.DeleteEventInput, data);
        const actor = yield* organizerReads(input.eventId);
        yield* MembershipService.use((s) => s.deleteEvent(actor, input.confirmSlug));
        return true;
      }),
    ),
  );

export const getTeam = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.EventId>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.EventId, data);
        const actor = yield* organizerReads(input.eventId);
        const members = yield* MembershipService.use((s) => s.team(input.eventId));
        return { members, canManage: actor.role === 'owner', me: actor.userId };
      }),
    ),
  );

export const addMember = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.MemberInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.MemberInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* MembershipService.use((s) => s.addMember(actor, input.email));
      }),
    ),
  );

export const removeMember = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.RemoveMemberInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.RemoveMemberInput, data);
        const actor = yield* organizerFor(input.eventId);
        yield* MembershipService.use((s) => s.removeMember(actor, input.userId));
        return true;
      }),
    ),
  );

/* ---------- event structure ---------- */

export const getOverview = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.EventId>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.EventId, data);
        yield* organizerReads(input.eventId);
        const [overview, stats, structure] = yield* Effect.all([
          EventService.use((s) => s.overview(input.eventId)),
          PreferenceService.use((s) => s.stats(input.eventId)),
          EventService.use((s) => s.structure(input.eventId)),
        ]);
        return { overview, stats, schools: structure.schools };
      }),
    ),
  );

export const getStructure = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.EventId>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.EventId, data);
        yield* organizerReads(input.eventId);
        return yield* EventService.use((s) => s.structure(input.eventId));
      }),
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

/* ---------- roster & invitation links ---------- */

export const listParticipants = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.ParticipantListInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.ParticipantListInput, data);
        yield* organizerReads(input.eventId);
        const page = yield* RosterService.use((s) =>
          s.list(input.eventId, input.search, input.offset),
        );
        const structure = yield* EventService.use((s) => s.structure(input.eventId));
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

/** A new link for one person; the previous link and its sessions stop working. */
export const issueParticipantLink = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ParticipantInviteInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.ParticipantInviteInput, data);
        const actor = yield* organizerFor(input.eventId);
        const [issued] = yield* AccessService.use((s) =>
          s.issueParticipantInvites(actor, [input.participantId]),
        );
        return { ref: issued?.ref ?? '', link: invitationLink(origin(), issued?.code ?? '') };
      }),
    ),
  );

export const revokeParticipantLink = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.ParticipantInviteInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.ParticipantInviteInput, data);
        const actor = yield* organizerFor(input.eventId);
        yield* AccessService.use((s) => s.revokeParticipantInvites(actor, input.participantId));
        return true;
      }),
    ),
  );

/**
 * Bulk links as CSV, returned once to the requesting organizer. Only digests
 * are stored, so an export always issues fresh links (scope "missing": people
 * without a usable link; "all": replaces every link).
 */
export const exportParticipantLinks = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.IssueLinksInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.IssueLinksInput, data);
        const actor = yield* organizerFor(input.eventId);
        yield* rateLimit('link-export', 10, 60_000, actor.userId);
        const structure = yield* EventService.use((s) => s.structure(input.eventId));
        const issued = yield* AccessService.use((s) =>
          s.issueParticipantInvites(actor, input.scope),
        );
        const names = structure.event.collectNames;
        const header = names ? ['referenz', 'name', 'link'] : ['referenz', 'link'];
        const rows = issued.map((i) => {
          const link = invitationLink(origin(), i.code);
          return names ? [i.ref, i.label, link] : [i.ref, link];
        });
        return {
          count: issued.length,
          filename: `einladungslinks-${structure.event.slug}.csv`,
          csv: toCsv([header, ...rows]),
        };
      }),
    ),
  );

export const getAccessLinks = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.EventId>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.EventId, data);
        yield* organizerReads(input.eventId);
        const invites = yield* AccessService.use((s) => s.listStaffInvites(input.eventId));
        const event = (yield* EventService.use((s) => s.structure(input.eventId))).event;
        return { event, invites };
      }),
    ),
  );

export const issueStaffLink = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.StaffInviteInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.StaffInviteInput, data);
        const actor = yield* organizerFor(input.eventId);
        const issued = yield* AccessService.use((s) =>
          s.issueStaffInvite(actor, input.kind, input.label),
        );
        return { label: issued.label, link: invitationLink(origin(), issued.code) };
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

/* ---------- allocation ---------- */

const AllocationQuery = Schema.Struct({ eventId: I.Uuid, runId: Schema.NullOr(I.Uuid) });

export const getAllocation = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof AllocationQuery>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(AllocationQuery, data);
        yield* organizerReads(input.eventId);
        const overview = yield* EventService.use((s) => s.overview(input.eventId));
        const stats = yield* PreferenceService.use((s) => s.stats(input.eventId));
        const runs = yield* AllocationService.use((s) => s.runs(input.eventId));
        const selected = runs.find((r) => r.id === input.runId) ?? runs[0];
        const detail = selected
          ? yield* AllocationService.use((s) => s.detail(input.eventId, selected.id))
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

const PlanQuery = Schema.Struct({
  eventId: I.Uuid,
  runId: I.Uuid,
  ref: I.ParticipantRefInput.fields.ref,
});

export const getParticipantPlan = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof PlanQuery>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(PlanQuery, data);
        yield* organizerReads(input.eventId);
        return yield* AllocationService.use((s) =>
          s.participantPlan(input.eventId, input.runId, input.ref),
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

/** Change, add or remove a discussion in a draft plan; participants are reassigned. */
export const editPlan = createServerFn({ method: 'POST' })
  .validator(typed<In<typeof I.PlanEditInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.PlanEditInput, data);
        const actor = yield* organizerFor(input.eventId);
        return yield* AllocationService.use((s) =>
          s.editPlan(actor, { runId: input.runId, revision: input.revision, edit: input.edit }),
        );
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
        yield* organizerReads(input.eventId);
        const kind = data.kind === 'summary' ? 'summary' : 'sessions';
        return yield* AllocationService.use((s) => s.exportCsv(input.eventId, input.runId, kind));
      }),
    ),
  );

/* ---------- admission ---------- */

export const getAdmission = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.EventId>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.EventId, data);
        yield* organizerReads(input.eventId);
        const overview = yield* EventService.use((s) => s.overview(input.eventId));
        const admission = yield* AdmissionService.use((s) => s.overview(input.eventId));
        return { event: overview.event, admission };
      }),
    ),
  );

export const lookupAdmission = createServerFn({ method: 'GET' })
  .validator(typed<In<typeof I.ParticipantRefInput>>())
  .handler(({ data }) =>
    runAction(
      Effect.gen(function* () {
        const input = yield* decode(I.ParticipantRefInput, data);
        yield* organizerReads(input.eventId);
        return yield* AdmissionService.use((s) => s.lookup(input.eventId, input.ref));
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
