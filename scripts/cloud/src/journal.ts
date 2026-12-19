import { Effect } from 'effect';
import { readJsonObject, writeJsonObject } from './json-store';
import type { Clock, ObjectStore } from './ports';
import type { CloudError, Environment, Mode, Root } from './types';

/**
 * Durable operation journal: operations/<env>/<operation_id>/journal.json.
 * Every phase change is written (If-Match) before the side effect it guards,
 * so a replacement execution can tell exactly which phases completed.
 */

export type Outcome = 'in_progress' | 'paused' | 'complete' | 'rolled_back' | 'recovery_required';
export type OperationKind = 'transition' | 'destroy';

export interface StageRecord {
  readonly name: string;
  readonly root: Root;
  readonly direction: 'forward' | 'rollback';
  readonly status: 'pending' | 'planned' | 'applied' | 'no-changes';
  readonly digest: string | null;
  /** Saved plan in the bootstrap bucket, bound to `digest`. */
  readonly plan_key: string | null;
  readonly binding: unknown;
  readonly summary: {
    readonly create: number;
    readonly update: number;
    readonly delete: number;
  } | null;
}

export interface O11yRecord {
  readonly decision: 'none' | 'freeze' | 'adopt' | 'resume-freeze' | 'skip-no-data';
  readonly host_before: 'absent' | 'stopped' | 'running';
  readonly manifest_id: string | null;
  readonly child_operation_id: string | null;
  readonly status: 'pending' | 'complete' | 'rolled_back';
}

export interface Journal {
  readonly schema: 1;
  readonly operation_id: string;
  readonly kind: OperationKind;
  readonly environment: Environment;
  readonly account_id: string;
  readonly source_commit: string;
  readonly previous_mode: Mode;
  readonly target_mode: Mode;
  readonly execution_id: string;
  readonly fencing_generation: number;
  readonly phase: string;
  readonly outcome: Outcome;
  readonly rollback_pending: boolean;
  readonly rollback_target: Mode | null;
  readonly stages: readonly StageRecord[];
  /** Non-OpenTofu steps already completed (desired-mode, drain, o11y-freeze, verify-*). */
  readonly completed_steps: readonly string[];
  /** True once the first state change (desired-mode write) happened. */
  readonly mutated: boolean;
  readonly o11y: O11yRecord | null;
  readonly failure: {
    readonly phase: string;
    readonly code: string;
    readonly message: string;
  } | null;
  readonly events: readonly {
    readonly at: string;
    readonly phase: string;
    readonly note: string;
  }[];
  readonly created_at: string;
  readonly updated_at: string;
}

export function journalKey(environment: Environment, operationId: string): string {
  return `operations/${environment}/${operationId}/journal.json`;
}

export interface JournalHandle {
  readonly journal: Journal;
  readonly etag: string;
}

export function readJournal(
  store: ObjectStore,
  environment: Environment,
  operationId: string,
): Effect.Effect<JournalHandle | null, CloudError> {
  return Effect.gen(function* () {
    const current = yield* readJsonObject<Journal>(store, journalKey(environment, operationId));
    return current ? { journal: current.value, etag: current.etag } : null;
  });
}

export function createJournal(
  store: ObjectStore,
  journal: Journal,
): Effect.Effect<JournalHandle, CloudError> {
  return Effect.gen(function* () {
    const etag = yield* writeJsonObject(
      store,
      journalKey(journal.environment, journal.operation_id),
      journal,
      {
        ifNoneMatch: '*',
      },
    );
    return { journal, etag };
  });
}

export function updateJournal(
  deps: { store: ObjectStore; clock: Clock },
  handle: JournalHandle,
  update: (journal: Journal) => Journal,
  note?: string,
): Effect.Effect<JournalHandle, CloudError> {
  return Effect.gen(function* () {
    const at = deps.clock.now().toISOString();
    const next0 = update(handle.journal);
    const next: Journal = {
      ...next0,
      updated_at: at,
      events: note ? [...next0.events, { at, phase: next0.phase, note }] : next0.events,
    };
    const etag = yield* writeJsonObject(
      deps.store,
      journalKey(next.environment, next.operation_id),
      next,
      { ifMatch: handle.etag },
    );
    return { journal: next, etag };
  });
}
