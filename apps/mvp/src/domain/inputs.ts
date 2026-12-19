/**
 * Effect Schemas for every external input accepted by server functions.
 * Shape validation only; authorization is enforced separately on the server.
 */
import { Schema } from 'effect';
import { PHASES } from './phases';

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point.
const noControl = Schema.isPattern(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/);

export const Text = (max: number, min = 1) =>
  Schema.Trim.pipe(Schema.check(Schema.isBetweenLength(min, max), noControl));

export const Uuid = Schema.String.pipe(Schema.check(Schema.isUUID()));
export const Code = Schema.Trim.pipe(
  Schema.check(
    Schema.isPattern(/^[A-Z0-9][A-Z0-9-]{0,15}$/, {
      message: 'Kürzel: A–Z, 0–9 und -, max. 16 Zeichen',
    }),
  ),
);
export const Capacity = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: 1, maximum: 5000 })),
);
export const Version = Schema.Int.pipe(
  Schema.check(Schema.isBetween({ minimum: 1, maximum: 1_000_000_000 })),
);
export const LocalDate = Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)));
export const LocalTime = Schema.String.pipe(Schema.check(Schema.isPattern(/^\d{2}:\d{2}$/)));
export const LocalDateTime = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/)),
);

export const EventId = Schema.Struct({ eventId: Uuid });

export const CreateEventInput = Schema.Struct({
  name: Text(120),
  slug: Schema.String.pipe(Schema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,62}$/))),
  timeZone: Text(64),
  startsOn: LocalDate,
});

export const UpdateEventInput = Schema.Struct({
  eventId: Uuid,
  version: Version,
  name: Text(120),
  venue: Text(160, 0),
  timeZone: Text(64),
  startsOn: LocalDate,
  endsOn: LocalDate,
  preferencesOpenFrom: Schema.NullOr(LocalDateTime),
  preferencesOpenUntil: Schema.NullOr(LocalDateTime),
  preferenceCount: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 6 }))),
  assignmentCount: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 4 }))),
  marketName: Text(80),
  marketLocation: Text(120, 0),
});

export const PhaseInput = Schema.Struct({
  eventId: Uuid,
  version: Version,
  to: Schema.Literals(PHASES),
});

export const SchoolInput = Schema.Struct({
  eventId: Uuid,
  id: Schema.NullOr(Uuid),
  code: Code,
  name: Text(120),
  marketSlotId: Schema.NullOr(Uuid),
});

export const RoomInput = Schema.Struct({
  eventId: Uuid,
  id: Schema.NullOr(Uuid),
  code: Code,
  name: Text(80),
  capacity: Capacity,
});

export const SlotInput = Schema.Struct({
  eventId: Uuid,
  id: Schema.NullOr(Uuid),
  code: Code,
  label: Text(80),
  date: LocalDate,
  start: LocalTime,
  end: LocalTime,
});

export const TopicInput = Schema.Struct({
  eventId: Uuid,
  id: Schema.NullOr(Uuid),
  code: Code,
  title: Text(120),
  description: Text(600, 0),
});

export const SessionInput = Schema.Struct({
  eventId: Uuid,
  id: Schema.NullOr(Uuid),
  topicId: Uuid,
  roomId: Uuid,
  slotId: Uuid,
  capacity: Capacity,
});

export const DeleteInput = Schema.Struct({
  eventId: Uuid,
  id: Uuid,
  entity: Schema.Literals(['school', 'room', 'slot', 'topic', 'session'] as const),
});

export const CsvInput = Schema.Struct({
  eventId: Uuid,
  csv: Schema.String.pipe(Schema.check(Schema.isMaxLength(600_000))),
});

export const SyntheticInput = Schema.Struct({
  eventId: Uuid,
  perSchool: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
});

export const ParticipantListInput = Schema.Struct({
  eventId: Uuid,
  search: Text(40, 0),
  offset: Schema.Int.pipe(Schema.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }))),
});

export const IssueInvitesInput = Schema.Struct({
  eventId: Uuid,
  /** Specific participants, or null for "all without an active invitation". */
  participantIds: Schema.NullOr(Schema.Array(Uuid).pipe(Schema.check(Schema.isMaxLength(5000)))),
});

export const ScannerInviteInput = Schema.Struct({ eventId: Uuid, label: Text(80) });
export const RevokeInput = Schema.Struct({ eventId: Uuid, invitationId: Uuid });

export const RedeemInput = Schema.Struct({
  code: Schema.String.pipe(Schema.check(Schema.isMaxLength(80))),
});

export const PreferencesInput = Schema.Struct({
  topicIds: Schema.Array(Uuid).pipe(Schema.check(Schema.isMaxLength(6))),
  /** Revision the participant edited; 0 for a first submission. */
  expectedRevision: Schema.Int.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
  ),
});

export const GenerateInput = Schema.Struct({
  eventId: Uuid,
  seed: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/))),
});

export const RunInput = Schema.Struct({ eventId: Uuid, runId: Uuid });
export const RunRevisionInput = Schema.Struct({ eventId: Uuid, runId: Uuid, revision: Version });

export const MoveInput = Schema.Struct({
  eventId: Uuid,
  runId: Uuid,
  revision: Version,
  participantId: Uuid,
  slotId: Uuid,
  /** Target session in that slot, or null to clear the slot. */
  sessionId: Schema.NullOr(Uuid),
});

export const ScanInput = Schema.Struct({
  code: Schema.String.pipe(Schema.check(Schema.isMaxLength(120))),
  method: Schema.Literals(['qr', 'manual'] as const),
});

export const ParticipantRefInput = Schema.Struct({
  eventId: Uuid,
  ref: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,40}$/))),
});

export const SelectEventInput = Schema.Struct({ eventId: Uuid });
