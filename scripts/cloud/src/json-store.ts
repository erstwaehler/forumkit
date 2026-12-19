import { Effect } from 'effect';
import type { ObjectStore, WriteCondition } from './ports';
import { type CloudError, fail } from './types';

export interface Versioned<T> {
  readonly value: T;
  readonly etag: string;
}

export function readJsonObject<T>(
  store: ObjectStore,
  key: string,
): Effect.Effect<Versioned<T> | null, CloudError> {
  return Effect.gen(function* () {
    const object = yield* store.get(key);
    if (!object) return null;
    const parsed = yield* Effect.tryPromise({
      try: async () => JSON.parse(object.body) as T,
      catch: () => fail('config', `Object ${key} is not valid JSON.`),
    });
    return { value: parsed, etag: object.etag };
  });
}

export function writeJsonObject<T>(
  store: ObjectStore,
  key: string,
  value: T,
  condition: WriteCondition,
): Effect.Effect<string, CloudError> {
  return store.put(key, `${JSON.stringify(value, null, 2)}\n`, condition);
}

/** Deterministic JSON with sorted keys, used for digests. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function sha256(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex');
}
