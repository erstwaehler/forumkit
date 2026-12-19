/**
 * EventService: event configuration, schools, rooms, slots, topics and
 * manually scheduled sessions, plus the event phase machine.
 *
 * Callers pass an already authorized organizer actor (see access.server.ts).
 * Every query is additionally scoped by `event_id`.
 */
import { Context, Effect, Layer, type Schema } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { type DomainError, fail } from '../../domain/errors';
import type {
  CreateEventInput,
  DeleteInput,
  PhaseInput,
  RoomInput,
  SchoolInput,
  SessionInput,
  SlotInput,
  TopicInput,
  UpdateEventInput,
} from '../../domain/inputs';
import { canTransition, type Phase, phaseLabel, structureEditable } from '../../domain/phases';
import { isValidTimeZone, localParts, zonedToUtc } from '../../domain/time';
import { audit, type EventRow, iso, loadEvent, mapSqlError } from '../sql.server';

export interface OrganizerActor {
  readonly kind: 'organizer';
  readonly userId: string;
  readonly eventId: string;
}

export interface EventDto {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly venue: string;
  readonly timeZone: string;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly phase: Phase;
  readonly preferencesOpenFrom: string | null;
  readonly preferencesOpenUntil: string | null;
  readonly preferencesOpenFromLocal: string | null;
  readonly preferencesOpenUntilLocal: string | null;
  readonly preferenceCount: number;
  readonly assignmentCount: number;
  readonly marketName: string;
  readonly marketLocation: string;
  readonly version: number;
}

export interface SchoolDto {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly marketSlotId: string | null;
  readonly participantCount: number;
}
export interface RoomDto {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly capacity: number;
}
export interface SlotDto {
  readonly id: string;
  readonly code: string;
  readonly label: string;
  readonly startsAt: string;
  readonly endsAt: string;
}
export interface TopicDto {
  readonly id: string;
  readonly code: string;
  readonly title: string;
  readonly description: string;
}
export interface SessionDto {
  readonly id: string;
  readonly topicId: string;
  readonly roomId: string;
  readonly slotId: string;
  readonly capacity: number;
}

export interface StructureDto {
  readonly event: EventDto;
  readonly schools: ReadonlyArray<SchoolDto>;
  readonly rooms: ReadonlyArray<RoomDto>;
  readonly slots: ReadonlyArray<SlotDto>;
  readonly topics: ReadonlyArray<TopicDto>;
  readonly sessions: ReadonlyArray<SessionDto>;
}

export interface OverviewDto {
  readonly event: EventDto;
  readonly counts: {
    readonly schools: number;
    readonly participants: number;
    readonly rooms: number;
    readonly slots: number;
    readonly topics: number;
    readonly sessions: number;
    readonly seats: number;
    readonly submissions: number;
    readonly activeInvitations: number;
    readonly participantsWithoutInvitation: number;
    readonly admitted: number;
  };
  readonly publishedVersion: number | null;
  readonly draftRuns: number;
}

export function toEventDto(row: EventRow): EventDto {
  const local = (d: Date | null) => {
    if (!d) return null;
    const p = localParts(d.toISOString(), row.timeZone);
    return `${p.date}T${p.time}`;
  };
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    venue: row.venue,
    timeZone: row.timeZone,
    startsOn: row.startsOn,
    endsOn: row.endsOn,
    phase: row.phase,
    preferencesOpenFrom: iso(row.preferencesOpenFrom),
    preferencesOpenUntil: iso(row.preferencesOpenUntil),
    preferencesOpenFromLocal: local(row.preferencesOpenFrom),
    preferencesOpenUntilLocal: local(row.preferencesOpenUntil),
    preferenceCount: row.preferenceCount,
    assignmentCount: row.assignmentCount,
    marketName: row.marketName,
    marketLocation: row.marketLocation,
    version: row.version,
  };
}

const overlaps = (a: { startsAt: Date; endsAt: Date }, b: { startsAt: Date; endsAt: Date }) =>
  a.startsAt < b.endsAt && b.startsAt < a.endsAt;

export class EventService extends Context.Service<
  EventService,
  {
    listForUser(
      userId: string,
    ): Effect.Effect<ReadonlyArray<Pick<EventDto, 'id' | 'name' | 'phase' | 'startsOn'>>>;
    isOrganizer(userId: string, eventId: string): Effect.Effect<boolean>;
    createEvent(
      userId: string,
      input: Schema.Schema.Type<typeof CreateEventInput>,
    ): Effect.Effect<EventDto, DomainError>;
    structure(eventId: string): Effect.Effect<StructureDto, DomainError>;
    overview(eventId: string): Effect.Effect<OverviewDto, DomainError>;
    updateEvent(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof UpdateEventInput>,
    ): Effect.Effect<EventDto, DomainError>;
    setPhase(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof PhaseInput>,
    ): Effect.Effect<EventDto, DomainError>;
    saveSchool(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof SchoolInput>,
    ): Effect.Effect<void, DomainError>;
    saveRoom(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof RoomInput>,
    ): Effect.Effect<void, DomainError>;
    saveSlot(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof SlotInput>,
    ): Effect.Effect<void, DomainError>;
    saveTopic(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof TopicInput>,
    ): Effect.Effect<void, DomainError>;
    saveSession(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof SessionInput>,
    ): Effect.Effect<void, DomainError>;
    deleteEntity(
      actor: OrganizerActor,
      input: Schema.Schema.Type<typeof DeleteInput>,
    ): Effect.Effect<void, DomainError>;
  }
>()('forumkit/mvp/EventService') {
  static readonly layer = Layer.effect(
    EventService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const orDie = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.orDie);

      /** Locks the event row and requires a phase that allows structural edits. */
      const lockEditable = (eventId: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId, true);
          if (!structureEditable(event.phase)) {
            return yield* Effect.fail(
              fail.phase(
                'Die Zuteilung ist veröffentlicht. Ziehe die Veröffentlichung zurück, bevor du Räume, Zeiten, Themen oder Sitzungen änderst.',
              ),
            );
          }
          yield* sql`UPDATE mvp.event SET updated_at = now() WHERE id = ${eventId}`;
          return event;
        });

      const loadSlots = (eventId: string) =>
        sql<{ id: string; code: string; label: string; startsAt: Date; endsAt: Date }>`
          SELECT id, code, label, starts_at, ends_at FROM mvp.time_slot WHERE event_id = ${eventId} ORDER BY starts_at, code`;

      /** Room double-booking: the same room in two time-overlapping slots. */
      const checkRoomCollisions = (eventId: string) =>
        Effect.gen(function* () {
          const rows = yield* sql<{ roomCode: string; a: string; b: string }>`
            SELECT r.code AS room_code, sa.label AS a, sb.label AS b
            FROM mvp.session x JOIN mvp.session y ON x.room_id = y.room_id AND x.id < y.id
            JOIN mvp.time_slot sa ON sa.id = x.slot_id JOIN mvp.time_slot sb ON sb.id = y.slot_id
            JOIN mvp.room r ON r.id = x.room_id
            WHERE x.event_id = ${eventId} AND sa.starts_at < sb.ends_at AND sb.starts_at < sa.ends_at
            LIMIT 1`;
          const hit = rows[0];
          if (hit) {
            return yield* Effect.fail(
              fail.conflict(
                `Raum ${hit.roomCode} ist in „${hit.a}“ und „${hit.b}“ gleichzeitig belegt.`,
              ),
            );
          }
        });

      const codeTaken = (table: string, eventId: string, code: string, id: string | null) =>
        sql<{ n: number }>`SELECT count(*)::int AS n FROM ${sql(`mvp.${table}`)}
          WHERE event_id = ${eventId} AND code = ${code} AND id IS DISTINCT FROM ${id}`.pipe(
          Effect.map((rows) => (rows[0]?.n ?? 0) > 0),
        );

      const requireOwnRow = (table: string, eventId: string, id: string) =>
        Effect.gen(function* () {
          const rows = yield* sql<{
            n: number;
          }>`SELECT count(*)::int AS n FROM ${sql(`mvp.${table}`)}
            WHERE event_id = ${eventId} AND id = ${id}`;
          if ((rows[0]?.n ?? 0) === 0) return yield* Effect.fail(fail.notFound());
        });

      const listForUser = (userId: string) =>
        orDie(
          sql<{ id: string; name: string; phase: Phase; startsOn: string }>`
            SELECT e.id, e.name, e.phase, e.starts_on::text AS starts_on FROM mvp.event e
            JOIN mvp.staff_membership m ON m.event_id = e.id AND m.user_id = ${userId}
            ORDER BY e.starts_on DESC, e.name`,
        );

      const isOrganizer = (userId: string, eventId: string) =>
        orDie(
          sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.staff_membership
            WHERE user_id = ${userId} AND event_id = ${eventId} AND role = 'organizer'`,
        ).pipe(Effect.map((rows) => (rows[0]?.n ?? 0) > 0));

      const createEvent = (userId: string, input: Schema.Schema.Type<typeof CreateEventInput>) =>
        Effect.gen(function* () {
          if (!isValidTimeZone(input.timeZone))
            return yield* Effect.fail(fail.invalid('Unbekannte Zeitzone.'));
          const taken = yield* sql<{
            n: number;
          }>`SELECT count(*)::int AS n FROM mvp.event WHERE slug = ${input.slug}`;
          if ((taken[0]?.n ?? 0) > 0)
            return yield* Effect.fail(fail.conflict('Dieses Kürzel ist bereits vergeben.'));
          const rows = yield* sql<{
            id: string;
          }>`INSERT INTO mvp.event (slug, name, time_zone, starts_on, ends_on)
            VALUES (${input.slug}, ${input.name}, ${input.timeZone}, ${input.startsOn}::date, ${input.startsOn}::date) RETURNING id`;
          const id = rows[0]?.id ?? '';
          yield* sql`INSERT INTO mvp.staff_membership (event_id, user_id, role) VALUES (${id}, ${userId}, 'organizer')`;
          yield* audit(sql, id, `user:${userId}`, 'event.created');
          return toEventDto(yield* loadEvent(sql, id));
        }).pipe(sql.withTransaction, mapSqlError());

      const structure = (eventId: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId);
          const [schools, rooms, slots, topics, sessions] = yield* Effect.all(
            [
              sql<SchoolDto>`SELECT s.id, s.code, s.name, s.market_slot_id,
                (SELECT count(*)::int FROM mvp.participant p WHERE p.school_id = s.id) AS participant_count
                FROM mvp.school s WHERE s.event_id = ${eventId} ORDER BY s.code`,
              sql<RoomDto>`SELECT id, code, name, capacity FROM mvp.room WHERE event_id = ${eventId} ORDER BY code`,
              loadSlots(eventId),
              sql<TopicDto>`SELECT id, code, title, description FROM mvp.topic WHERE event_id = ${eventId} ORDER BY code`,
              sql<SessionDto>`SELECT x.id, x.topic_id, x.room_id, x.slot_id, x.capacity FROM mvp.session x
                JOIN mvp.time_slot s ON s.id = x.slot_id JOIN mvp.room r ON r.id = x.room_id
                WHERE x.event_id = ${eventId} ORDER BY s.starts_at, r.code`,
            ],
            { concurrency: 'unbounded' },
          );
          return {
            event: toEventDto(event),
            schools,
            rooms,
            slots: slots.map((s) => ({
              ...s,
              startsAt: s.startsAt.toISOString(),
              endsAt: s.endsAt.toISOString(),
            })),
            topics,
            sessions,
          } satisfies StructureDto;
        }).pipe(mapSqlError());

      const overview = (eventId: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId);
          const rows = yield* sql<
            OverviewDto['counts'] & { publishedVersion: number | null; draftRuns: number }
          >`
            SELECT
              (SELECT count(*)::int FROM mvp.school WHERE event_id = ${eventId}) AS schools,
              (SELECT count(*)::int FROM mvp.participant WHERE event_id = ${eventId}) AS participants,
              (SELECT count(*)::int FROM mvp.room WHERE event_id = ${eventId}) AS rooms,
              (SELECT count(*)::int FROM mvp.time_slot WHERE event_id = ${eventId}) AS slots,
              (SELECT count(*)::int FROM mvp.topic WHERE event_id = ${eventId}) AS topics,
              (SELECT count(*)::int FROM mvp.session WHERE event_id = ${eventId}) AS sessions,
              (SELECT coalesce(sum(capacity), 0)::int FROM mvp.session WHERE event_id = ${eventId}) AS seats,
              (SELECT count(*)::int FROM mvp.preference_submission WHERE event_id = ${eventId} AND revision > 0) AS submissions,
              (SELECT count(*)::int FROM mvp.invitation WHERE event_id = ${eventId} AND kind = 'participant'
                AND revoked_at IS NULL AND expires_at > now()) AS active_invitations,
              (SELECT count(*)::int FROM mvp.participant p WHERE p.event_id = ${eventId} AND NOT EXISTS (
                SELECT 1 FROM mvp.invitation i WHERE i.participant_id = p.id AND i.revoked_at IS NULL AND i.expires_at > now()
              )) AS participants_without_invitation,
              (SELECT count(DISTINCT participant_id)::int FROM mvp.admission WHERE event_id = ${eventId}) AS admitted,
              (SELECT version FROM mvp.allocation_run WHERE event_id = ${eventId} AND status = 'published') AS published_version,
              (SELECT count(*)::int FROM mvp.allocation_run WHERE event_id = ${eventId} AND status = 'draft') AS draft_runs`;
          const r = rows[0];
          if (!r) return yield* Effect.fail(fail.notFound('Veranstaltung'));
          const { publishedVersion, draftRuns, ...counts } = r;
          return {
            event: toEventDto(event),
            counts,
            publishedVersion,
            draftRuns,
          } satisfies OverviewDto;
        }).pipe(mapSqlError());

      const updateEvent = (
        actor: OrganizerActor,
        input: Schema.Schema.Type<typeof UpdateEventInput>,
      ) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (event.version !== input.version) return yield* Effect.fail(fail.stale());
          if (!isValidTimeZone(input.timeZone))
            return yield* Effect.fail(fail.invalid('Unbekannte Zeitzone.'));
          if (input.endsOn < input.startsOn) {
            return yield* Effect.fail(
              fail.invalid('Das Enddatum darf nicht vor dem Startdatum liegen.'),
            );
          }
          if (input.assignmentCount > input.preferenceCount) {
            return yield* Effect.fail(
              fail.invalid(
                'Es müssen mindestens so viele Wünsche wie Zuteilungen abgefragt werden.',
              ),
            );
          }
          const countsChanged =
            input.preferenceCount !== event.preferenceCount ||
            input.assignmentCount !== event.assignmentCount;
          if ((countsChanged || input.timeZone !== event.timeZone) && event.phase !== 'draft') {
            return yield* Effect.fail(
              fail.phase(
                'Anzahl der Wünsche/Zuteilungen und Zeitzone sind nur im Entwurf änderbar.',
              ),
            );
          }
          const toUtc = (local: string | null) => {
            if (!local) return null;
            const [date = '', time = ''] = local.split('T');
            return zonedToUtc(date, time, input.timeZone);
          };
          const from = toUtc(input.preferencesOpenFrom);
          const until = toUtc(input.preferencesOpenUntil);
          if ((input.preferencesOpenFrom && !from) || (input.preferencesOpenUntil && !until)) {
            return yield* Effect.fail(fail.invalid('Ungültiges Datum im Wunschzeitraum.'));
          }
          if (from && until && until <= from) {
            return yield* Effect.fail(
              fail.invalid('Das Ende des Wunschzeitraums muss nach dem Beginn liegen.'),
            );
          }
          yield* sql`UPDATE mvp.event SET name = ${input.name}, venue = ${input.venue}, time_zone = ${input.timeZone},
            starts_on = ${input.startsOn}::date, ends_on = ${input.endsOn}::date,
            preferences_open_from = ${from}, preferences_open_until = ${until},
            preference_count = ${input.preferenceCount}, assignment_count = ${input.assignmentCount},
            market_name = ${input.marketName}, market_location = ${input.marketLocation},
            version = version + 1, updated_at = now() WHERE id = ${actor.eventId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'event.updated');
          return toEventDto(yield* loadEvent(sql, actor.eventId));
        }).pipe(sql.withTransaction, mapSqlError());

      const setPhase = (actor: OrganizerActor, input: Schema.Schema.Type<typeof PhaseInput>) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId, true);
          if (event.version !== input.version) return yield* Effect.fail(fail.stale());
          if (!canTransition(event.phase, input.to)) {
            return yield* Effect.fail(
              fail.phase(
                `Wechsel von „${phaseLabel[event.phase]}“ zu „${phaseLabel[input.to]}“ ist nicht erlaubt.`,
              ),
            );
          }
          if (input.to === 'preferences_open') {
            const rows = yield* sql<{
              topics: number;
              sessions: number;
              participants: number;
            }>`SELECT
              (SELECT count(*)::int FROM mvp.topic WHERE event_id = ${actor.eventId}) AS topics,
              (SELECT count(*)::int FROM mvp.session WHERE event_id = ${actor.eventId}) AS sessions,
              (SELECT count(*)::int FROM mvp.participant WHERE event_id = ${actor.eventId}) AS participants`;
            const c = rows[0];
            if (!c || c.topics < event.preferenceCount) {
              return yield* Effect.fail(
                fail.invalid(
                  `Für ${event.preferenceCount} Wünsche werden mindestens ${event.preferenceCount} Themen benötigt.`,
                ),
              );
            }
            if (c.sessions === 0 || c.participants === 0) {
              return yield* Effect.fail(fail.invalid('Lege zuerst Sitzungen und Teilnehmende an.'));
            }
          }
          if (event.phase === 'allocation_published' && input.to === 'allocation_draft') {
            // Withdraw publication: the published run becomes a draft again.
            yield* sql`UPDATE mvp.allocation_run SET status = 'draft', published_at = NULL, published_by = NULL,
              revision = revision + 1 WHERE event_id = ${actor.eventId} AND status = 'published'`;
          }
          yield* sql`UPDATE mvp.event SET phase = ${input.to}, version = version + 1, updated_at = now()
            WHERE id = ${actor.eventId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, 'event.phase', {
            from: event.phase,
            to: input.to,
          });
          return toEventDto(yield* loadEvent(sql, actor.eventId));
        }).pipe(sql.withTransaction, mapSqlError());

      const saveSchool = (actor: OrganizerActor, input: Schema.Schema.Type<typeof SchoolInput>) =>
        Effect.gen(function* () {
          yield* lockEditable(actor.eventId);
          if (input.id) yield* requireOwnRow('school', actor.eventId, input.id);
          if (yield* codeTaken('school', actor.eventId, input.code, input.id)) {
            return yield* Effect.fail(
              fail.conflict(`Das Kürzel ${input.code} ist bereits vergeben.`),
            );
          }
          if (input.marketSlotId)
            yield* requireOwnRow('time_slot', actor.eventId, input.marketSlotId);
          if (input.id) {
            yield* sql`UPDATE mvp.school SET code = ${input.code}, name = ${input.name}, market_slot_id = ${input.marketSlotId}
              WHERE id = ${input.id} AND event_id = ${actor.eventId}`;
          } else {
            yield* sql`INSERT INTO mvp.school (event_id, code, name, market_slot_id)
              VALUES (${actor.eventId}, ${input.code}, ${input.name}, ${input.marketSlotId})`;
          }
        }).pipe(sql.withTransaction, mapSqlError());

      const saveRoom = (actor: OrganizerActor, input: Schema.Schema.Type<typeof RoomInput>) =>
        Effect.gen(function* () {
          yield* lockEditable(actor.eventId);
          if (input.id) yield* requireOwnRow('room', actor.eventId, input.id);
          if (yield* codeTaken('room', actor.eventId, input.code, input.id)) {
            return yield* Effect.fail(
              fail.conflict(`Das Kürzel ${input.code} ist bereits vergeben.`),
            );
          }
          if (input.id) {
            const larger = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.session
              WHERE room_id = ${input.id} AND capacity > ${input.capacity}`;
            if ((larger[0]?.n ?? 0) > 0) {
              return yield* Effect.fail(
                fail.conflict(
                  'Mindestens eine Sitzung in diesem Raum hat mehr Plätze. Reduziere zuerst die Sitzung.',
                ),
              );
            }
            yield* sql`UPDATE mvp.room SET code = ${input.code}, name = ${input.name}, capacity = ${input.capacity}
              WHERE id = ${input.id} AND event_id = ${actor.eventId}`;
          } else {
            yield* sql`INSERT INTO mvp.room (event_id, code, name, capacity)
              VALUES (${actor.eventId}, ${input.code}, ${input.name}, ${input.capacity})`;
          }
        }).pipe(sql.withTransaction, mapSqlError());

      const saveSlot = (actor: OrganizerActor, input: Schema.Schema.Type<typeof SlotInput>) =>
        Effect.gen(function* () {
          const event = yield* lockEditable(actor.eventId);
          if (input.id) yield* requireOwnRow('time_slot', actor.eventId, input.id);
          if (yield* codeTaken('time_slot', actor.eventId, input.code, input.id)) {
            return yield* Effect.fail(
              fail.conflict(`Das Kürzel ${input.code} ist bereits vergeben.`),
            );
          }
          if (input.date < event.startsOn || input.date > event.endsOn) {
            return yield* Effect.fail(
              fail.invalid('Das Datum liegt außerhalb des Veranstaltungszeitraums.'),
            );
          }
          const startsAt = zonedToUtc(input.date, input.start, event.timeZone);
          const endsAt = zonedToUtc(input.date, input.end, event.timeZone);
          if (!startsAt || !endsAt) return yield* Effect.fail(fail.invalid('Ungültige Uhrzeit.'));
          if (endsAt <= startsAt)
            return yield* Effect.fail(fail.invalid('Das Ende muss nach dem Beginn liegen.'));
          if (input.id) {
            yield* sql`UPDATE mvp.time_slot SET code = ${input.code}, label = ${input.label},
              starts_at = ${startsAt}, ends_at = ${endsAt} WHERE id = ${input.id} AND event_id = ${actor.eventId}`;
          } else {
            yield* sql`INSERT INTO mvp.time_slot (event_id, code, label, starts_at, ends_at)
              VALUES (${actor.eventId}, ${input.code}, ${input.label}, ${startsAt}, ${endsAt})`;
          }
          yield* checkRoomCollisions(actor.eventId);
        }).pipe(sql.withTransaction, mapSqlError());

      const saveTopic = (actor: OrganizerActor, input: Schema.Schema.Type<typeof TopicInput>) =>
        Effect.gen(function* () {
          yield* lockEditable(actor.eventId);
          if (input.id) yield* requireOwnRow('topic', actor.eventId, input.id);
          if (yield* codeTaken('topic', actor.eventId, input.code, input.id)) {
            return yield* Effect.fail(
              fail.conflict(`Das Kürzel ${input.code} ist bereits vergeben.`),
            );
          }
          if (input.id) {
            yield* sql`UPDATE mvp.topic SET code = ${input.code}, title = ${input.title}, description = ${input.description}
              WHERE id = ${input.id} AND event_id = ${actor.eventId}`;
          } else {
            yield* sql`INSERT INTO mvp.topic (event_id, code, title, description)
              VALUES (${actor.eventId}, ${input.code}, ${input.title}, ${input.description})`;
          }
        }).pipe(sql.withTransaction, mapSqlError());

      const saveSession = (actor: OrganizerActor, input: Schema.Schema.Type<typeof SessionInput>) =>
        Effect.gen(function* () {
          yield* lockEditable(actor.eventId);
          if (input.id) yield* requireOwnRow('session', actor.eventId, input.id);
          yield* requireOwnRow('topic', actor.eventId, input.topicId);
          yield* requireOwnRow('time_slot', actor.eventId, input.slotId);
          const room = (yield* sql<{
            capacity: number;
            code: string;
          }>`SELECT capacity, code FROM mvp.room
            WHERE id = ${input.roomId} AND event_id = ${actor.eventId}`)[0];
          if (!room) return yield* Effect.fail(fail.notFound('Raum'));
          if (input.capacity > room.capacity) {
            return yield* Effect.fail(
              fail.invalid(
                `Die Sitzung darf höchstens ${room.capacity} Plätze haben (Raum ${room.code}).`,
              ),
            );
          }
          const slots = yield* loadSlots(actor.eventId);
          const target = slots.find((s) => s.id === input.slotId);
          const others = yield* sql<{
            id: string;
            slotId: string;
            topicId: string;
            roomId: string;
          }>`
            SELECT id, slot_id, topic_id, room_id FROM mvp.session
            WHERE event_id = ${actor.eventId} AND id IS DISTINCT FROM ${input.id}`;
          for (const other of others) {
            const slot = slots.find((s) => s.id === other.slotId);
            if (!target || !slot || !overlaps(target, slot)) continue;
            if (other.roomId === input.roomId) {
              return yield* Effect.fail(
                fail.conflict(`Raum ${room.code} ist zu dieser Zeit bereits belegt.`),
              );
            }
          }
          if (input.id) {
            yield* sql`UPDATE mvp.session SET topic_id = ${input.topicId}, room_id = ${input.roomId},
              slot_id = ${input.slotId}, capacity = ${input.capacity} WHERE id = ${input.id} AND event_id = ${actor.eventId}`;
          } else {
            yield* sql`INSERT INTO mvp.session (event_id, topic_id, room_id, slot_id, capacity)
              VALUES (${actor.eventId}, ${input.topicId}, ${input.roomId}, ${input.slotId}, ${input.capacity})`;
          }
        }).pipe(
          sql.withTransaction,
          mapSqlError('Raum und Zeitfenster sind bereits durch eine andere Sitzung belegt.'),
        );

      const tables = {
        school: 'school',
        room: 'room',
        slot: 'time_slot',
        topic: 'topic',
        session: 'session',
      } as const;
      const deleteEntity = (actor: OrganizerActor, input: Schema.Schema.Type<typeof DeleteInput>) =>
        Effect.gen(function* () {
          yield* lockEditable(actor.eventId);
          const table = tables[input.entity];
          yield* requireOwnRow(table, actor.eventId, input.id);
          if (input.entity === 'session') {
            // Draft allocation runs referencing this session are discarded explicitly.
            const used = yield* sql<{
              n: number;
            }>`SELECT count(*)::int AS n FROM mvp.assignment WHERE session_id = ${input.id}`;
            if ((used[0]?.n ?? 0) > 0) {
              return yield* Effect.fail(
                fail.conflict(
                  'Diese Sitzung ist in einem Zuteilungsentwurf enthalten. Lösche zuerst den Entwurf.',
                ),
              );
            }
          }
          yield* sql`DELETE FROM ${sql(`mvp.${table}`)} WHERE id = ${input.id} AND event_id = ${actor.eventId}`;
          yield* audit(sql, actor.eventId, `user:${actor.userId}`, `${input.entity}.deleted`);
        }).pipe(
          sql.withTransaction,
          mapSqlError(
            'Der Eintrag wird noch verwendet (z. B. von Sitzungen, Teilnehmenden oder Wünschen).',
          ),
        );

      return EventService.of({
        listForUser,
        isOrganizer,
        createEvent,
        structure,
        overview,
        updateEvent,
        setPhase,
        saveSchool,
        saveRoom,
        saveSlot,
        saveTopic,
        saveSession,
        deleteEntity,
      });
    }),
  );
}
