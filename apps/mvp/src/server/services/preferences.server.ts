/**
 * PreferenceService: ranked topic choices. Participants can only read and
 * write their own submission (the actor carries the participant id; no
 * participant id is ever accepted from the client). Organizers see aggregates.
 */
import { Context, Effect, Layer } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { type DomainError, fail } from '../../domain/errors';
import type { Phase } from '../../domain/phases';
import { loadEvent, mapSqlError } from '../sql.server';
import type { ParticipantActor } from './access.server';

export interface PreferenceView {
  readonly event: {
    readonly name: string;
    readonly venue: string;
    readonly timeZone: string;
    readonly startsOn: string;
    readonly phase: Phase;
    readonly preferencesOpenFrom: string | null;
    readonly preferencesOpenUntil: string | null;
  };
  readonly participantLabel: string;
  readonly window: 'open' | 'not_yet_open' | 'closed';
  readonly preferenceCount: number;
  readonly topics: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly description: string;
  }>;
  readonly current: {
    readonly topicIds: ReadonlyArray<string>;
    readonly revision: number;
    readonly updatedAt: string;
  } | null;
}

export interface PreferenceStats {
  readonly participants: number;
  readonly submitted: number;
  readonly preferenceCount: number;
  readonly topics: ReadonlyArray<{
    readonly topicId: string;
    readonly code: string;
    readonly title: string;
    readonly byRank: ReadonlyArray<number>;
    readonly seats: number;
  }>;
  readonly schools: ReadonlyArray<{
    readonly code: string;
    readonly participants: number;
    readonly submitted: number;
  }>;
}

export class PreferenceService extends Context.Service<
  PreferenceService,
  {
    view(actor: ParticipantActor): Effect.Effect<PreferenceView, DomainError>;
    submit(
      actor: ParticipantActor,
      topicIds: ReadonlyArray<string>,
      expectedRevision: number,
    ): Effect.Effect<{ revision: number; unchanged: boolean }, DomainError>;
    stats(eventId: string): Effect.Effect<PreferenceStats, DomainError>;
  }
>()('forumkit/mvp/PreferenceService') {
  static readonly layer = Layer.effect(
    PreferenceService,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      const windowState = (event: {
        phase: Phase;
        preferencesOpenFrom: Date | null;
        preferencesOpenUntil: Date | null;
      }): PreferenceView['window'] => {
        const now = Date.now();
        if (event.phase === 'draft') return 'not_yet_open';
        if (event.phase !== 'preferences_open') return 'closed';
        if (event.preferencesOpenFrom && now < event.preferencesOpenFrom.getTime())
          return 'not_yet_open';
        if (event.preferencesOpenUntil && now >= event.preferencesOpenUntil.getTime())
          return 'closed';
        return 'open';
      };

      const current = (participantId: string) =>
        Effect.gen(function* () {
          const sub = (yield* sql<{ revision: number; updatedAt: Date }>`
            SELECT revision, updated_at FROM mvp.preference_submission WHERE participant_id = ${participantId} AND revision > 0`)[0];
          if (!sub) return null;
          const choices = yield* sql<{ topicId: string }>`SELECT topic_id FROM mvp.preference_choice
            WHERE participant_id = ${participantId} ORDER BY rank`;
          return {
            topicIds: choices.map((c) => c.topicId),
            revision: sub.revision,
            updatedAt: sub.updatedAt.toISOString(),
          };
        });

      const view = (actor: ParticipantActor) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, actor.eventId);
          const label = (yield* sql<{
            displayLabel: string;
          }>`SELECT coalesce(display_label, ref) AS display_label FROM mvp.participant
            WHERE id = ${actor.participantId} AND event_id = ${actor.eventId}`)[0];
          if (!label) return yield* Effect.fail(fail.unauthenticated());
          const topics = yield* sql<{ id: string; title: string; description: string }>`
            SELECT id, title, description FROM mvp.topic WHERE event_id = ${actor.eventId} ORDER BY title`;
          return {
            event: {
              name: event.name,
              venue: event.venue,
              timeZone: event.timeZone,
              startsOn: event.startsOn,
              phase: event.phase,
              preferencesOpenFrom: event.preferencesOpenFrom?.toISOString() ?? null,
              preferencesOpenUntil: event.preferencesOpenUntil?.toISOString() ?? null,
            },
            participantLabel: label.displayLabel,
            window: windowState(event),
            preferenceCount: event.preferenceCount,
            topics,
            current: yield* current(actor.participantId),
          } satisfies PreferenceView;
        }).pipe(mapSqlError());

      const submit = (
        actor: ParticipantActor,
        topicIds: ReadonlyArray<string>,
        expectedRevision: number,
      ) =>
        Effect.gen(function* () {
          // FOR SHARE on the event serializes with phase changes (closing takes FOR UPDATE).
          const event = (yield* sql<{
            phase: Phase;
            preferenceCount: number;
            preferencesOpenFrom: Date | null;
            preferencesOpenUntil: Date | null;
          }>`SELECT phase, preference_count, preferences_open_from, preferences_open_until
            FROM mvp.event WHERE id = ${actor.eventId} FOR SHARE`)[0];
          if (!event) return yield* Effect.fail(fail.notFound('Veranstaltung'));
          if (windowState(event) !== 'open') {
            return yield* Effect.fail(fail.phase('Die Wunschabgabe ist derzeit geschlossen.'));
          }
          if (topicIds.length !== event.preferenceCount) {
            return yield* Effect.fail(
              fail.invalid(
                `Bitte wähle genau ${event.preferenceCount} Themen in einer Reihenfolge.`,
              ),
            );
          }
          if (new Set(topicIds).size !== topicIds.length) {
            return yield* Effect.fail(fail.invalid('Jedes Thema darf nur einmal gewählt werden.'));
          }
          const known = yield* sql<{ n: number }>`SELECT count(*)::int AS n FROM mvp.topic
            WHERE event_id = ${actor.eventId} AND id IN ${sql.in(topicIds)}`;
          if ((known[0]?.n ?? 0) !== topicIds.length) {
            return yield* Effect.fail(
              fail.invalid('Mindestens ein Thema gehört nicht zu dieser Veranstaltung.'),
            );
          }
          // Create-or-lock the submission row. Concurrent first submissions wait on
          // the primary key here and then see the committed revision.
          yield* sql`INSERT INTO mvp.preference_submission (participant_id, event_id, revision)
            VALUES (${actor.participantId}, ${actor.eventId}, 0) ON CONFLICT (participant_id) DO NOTHING`;
          const revision =
            (yield* sql<{ revision: number }>`SELECT revision FROM mvp.preference_submission
              WHERE participant_id = ${actor.participantId} FOR UPDATE`)[0]?.revision ?? 0;
          const stored = revision > 0 ? yield* current(actor.participantId) : null;
          const identical = stored !== null && stored.topicIds.join() === topicIds.join();
          if (identical) return { revision, unchanged: true };
          if (revision !== expectedRevision) return yield* Effect.fail(fail.stale());
          yield* sql`DELETE FROM mvp.preference_choice WHERE participant_id = ${actor.participantId}`;
          yield* sql`UPDATE mvp.preference_submission SET revision = revision + 1, updated_at = now()
            WHERE participant_id = ${actor.participantId}`;
          for (const [index, topicId] of topicIds.entries()) {
            yield* sql`INSERT INTO mvp.preference_choice (participant_id, event_id, rank, topic_id)
              VALUES (${actor.participantId}, ${actor.eventId}, ${index + 1}, ${topicId})`;
          }
          return { revision: revision + 1, unchanged: false };
        }).pipe(
          sql.withTransaction,
          mapSqlError('Die Wünsche wurden gleichzeitig geändert. Bitte erneut versuchen.'),
        );

      const stats = (eventId: string) =>
        Effect.gen(function* () {
          const event = yield* loadEvent(sql, eventId);
          const totals = (yield* sql<{ participants: number; submitted: number }>`SELECT
            (SELECT count(*)::int FROM mvp.participant WHERE event_id = ${eventId}) AS participants,
            (SELECT count(*)::int FROM mvp.preference_submission WHERE event_id = ${eventId} AND revision > 0) AS submitted`)[0];
          const topics = yield* sql<{ id: string; code: string; title: string; seats: number }>`
            SELECT t.id, t.code, t.title, coalesce((
              -- Seats in the newest plan (published first); 0 before the first plan.
              SELECT sum(x.capacity) FROM mvp.run_session x WHERE x.topic_id = t.id AND x.run_id = (
                SELECT r.id FROM mvp.allocation_run r WHERE r.event_id = ${eventId}
                ORDER BY (r.status = 'published') DESC, r.version DESC LIMIT 1)
            ), 0)::int AS seats
            FROM mvp.topic t WHERE t.event_id = ${eventId} ORDER BY t.code`;
          const counts = yield* sql<{ topicId: string; rank: number; n: number }>`
            SELECT topic_id, rank, count(*)::int AS n FROM mvp.preference_choice
            WHERE event_id = ${eventId} GROUP BY topic_id, rank`;
          const schools = yield* sql<{ code: string; participants: number; submitted: number }>`
            SELECT s.code, count(p.id)::int AS participants, count(ps.participant_id)::int AS submitted
            FROM mvp.school s LEFT JOIN mvp.participant p ON p.school_id = s.id
            LEFT JOIN mvp.preference_submission ps ON ps.participant_id = p.id AND ps.revision > 0
            WHERE s.event_id = ${eventId} GROUP BY s.code ORDER BY s.code`;
          return {
            participants: totals?.participants ?? 0,
            submitted: totals?.submitted ?? 0,
            preferenceCount: event.preferenceCount,
            topics: topics.map((t) => ({
              topicId: t.id,
              code: t.code,
              title: t.title,
              seats: t.seats,
              byRank: Array.from(
                { length: event.preferenceCount },
                (_, i) => counts.find((c) => c.topicId === t.id && c.rank === i + 1)?.n ?? 0,
              ),
            })),
            schools,
          } satisfies PreferenceStats;
        }).pipe(mapSqlError());

      return PreferenceService.of({ view, submit, stats });
    }),
  );
}
