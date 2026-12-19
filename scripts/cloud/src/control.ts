import { Effect } from 'effect';
import { readJsonObject, writeJsonObject } from './json-store';
import type { Clock, ObjectStore } from './ports';
import { type CloudError, type Environment, fail, type Mode } from './types';

/**
 * Desired-mode record: environment-control/<env>.json, schema v1, in the
 * versioned bootstrap bucket. Separate from the operation journal and from
 * OpenTofu state. Writes are conditional on the previously read ETag.
 * FK-003C may call `get`; only the Cloud controller calls `set`.
 */

export interface ControlRecord {
  readonly schema: 1;
  readonly desired_mode: Mode;
  readonly generation: number;
  readonly operation_id: string | null;
  readonly updated_at: string;
}

export function controlKey(environment: Environment): string {
  return `environment-control/${environment}.json`;
}

/** A missing record means the environment has never been brought up: dead. */
export function getControl(
  store: ObjectStore,
  environment: Environment,
): Effect.Effect<{ record: ControlRecord; etag: string | null }, CloudError> {
  return Effect.gen(function* () {
    const current = yield* readJsonObject<ControlRecord>(store, controlKey(environment));
    if (!current) {
      return {
        record: {
          schema: 1,
          desired_mode: 'dead',
          generation: 0,
          operation_id: null,
          updated_at: '',
        },
        etag: null,
      };
    }
    if (current.value.schema !== 1) {
      return yield* Effect.fail(fail('config', 'Unsupported environment-control schema.'));
    }
    return { record: current.value, etag: current.etag };
  });
}

export function setControl(
  deps: { store: ObjectStore; clock: Clock },
  environment: Environment,
  mode: Mode,
  operationId: string,
  expected: { etag: string | null; generation: number },
): Effect.Effect<ControlRecord, CloudError> {
  return Effect.gen(function* () {
    const record: ControlRecord = {
      schema: 1,
      desired_mode: mode,
      generation: expected.generation + 1,
      operation_id: operationId,
      updated_at: deps.clock.now().toISOString(),
    };
    yield* writeJsonObject(
      deps.store,
      controlKey(environment),
      record,
      expected.etag === null ? { ifNoneMatch: '*' } : { ifMatch: expected.etag },
    ).pipe(
      Effect.mapError((error) =>
        error.code === 'precondition-failed'
          ? fail(
              'operation-conflict',
              'environment-control changed concurrently; refusing to overwrite it.',
            )
          : error,
      ),
    );
    return record;
  });
}
