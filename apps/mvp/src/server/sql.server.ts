import { Effect } from 'effect';
import type * as SqlClient from 'effect/sql/SqlClient';
import type { SqlError } from 'effect/sql/SqlError';
import { DomainError, fail } from '../domain/errors';
import { isPhase, type Phase } from '../domain/phases';

export interface EventRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly venue: string;
  readonly timeZone: string;
  readonly startsOn: string;
  readonly endsOn: string;
  readonly phase: Phase;
  readonly preferencesOpenFrom: Date | null;
  readonly preferencesOpenUntil: Date | null;
  readonly preferenceCount: number;
  readonly assignmentCount: number;
  readonly marketName: string;
  readonly marketLocation: string;
  readonly version: number;
  readonly organizationId: string;
  readonly archivedAt: Date | null;
  readonly collectNames: boolean;
  readonly marketCapacity: number | null;
  readonly solverPolicy: 'lexicographic' | 'weighted';
  readonly rankWeights: ReadonlyArray<number>;
}

/**
 * Maps database failures: constraint violations become a user-facing conflict,
 * everything else is a defect logged without query parameters or row data.
 */
export const mapSqlError =
  (
    conflictMessage = 'Die Änderung verletzt eine Datenbankregel (z. B. noch verwendete Einträge).',
  ) =>
  <A, R>(effect: Effect.Effect<A, SqlError | DomainError, R>): Effect.Effect<A, DomainError, R> =>
    effect.pipe(
      Effect.catch((error) => {
        if (error instanceof DomainError) return Effect.fail(error);
        const reason = (error as SqlError).reason?._tag;
        if (reason === 'UniqueViolation' || reason === 'ConstraintError') {
          return Effect.fail(fail.conflict(conflictMessage));
        }
        if (
          reason === 'SerializationError' ||
          reason === 'DeadlockError' ||
          reason === 'LockTimeoutError'
        ) {
          return Effect.fail(fail.stale());
        }
        return Effect.die(new Error(`database operation failed (${reason ?? 'unknown'})`));
      }),
    );

const eventColumns = `id, slug, name, venue, time_zone, starts_on::text AS starts_on, ends_on::text AS ends_on,
  phase, preferences_open_from, preferences_open_until, preference_count, assignment_count,
  market_name, market_location, version, organization_id, archived_at, collect_names,
  market_capacity, solver_policy, rank_weights`;

export const loadEvent = (sql: SqlClient.SqlClient, eventId: string, forUpdate = false) =>
  Effect.gen(function* () {
    const rows =
      yield* sql<EventRow>`SELECT ${sql.literal(eventColumns)} FROM mvp.event WHERE id = ${eventId}
      ${sql.literal(forUpdate ? 'FOR UPDATE' : '')}`;
    const row = rows[0];
    if (!row || !isPhase(row.phase)) return yield* Effect.fail(fail.notFound('Veranstaltung'));
    return row;
  });

export const audit = (
  sql: SqlClient.SqlClient,
  eventId: string | null,
  actor: string,
  action: string,
  detail: Record<string, string | number | boolean | null> = {},
) =>
  sql`INSERT INTO mvp.audit_log (event_id, actor, action, detail) VALUES (${eventId}, ${actor}, ${action}, ${JSON.stringify(detail)}::jsonb)`;

export const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);
