/**
 * PostgreSQL integration: Effect SQL (`effect/sql`) with the `@effect/sql-pg`
 * driver. Repositories and services depend on `SqlClient`, so tests and a
 * future gRPC adapter can swap the layer without touching domain code.
 */
import { PgClient } from '@effect/sql-pg';
import { Effect, type Layer, String as Str } from 'effect';
import * as Migrator from 'effect/sql/Migrator';
import * as SqlClient from 'effect/sql/SqlClient';
import type { MvpConfig } from './config.server';

export const makeSqlLayer = (config: Pick<MvpConfig, 'databaseUrl'>, maxConnections = 10) =>
  PgClient.layer({
    url: config.databaseUrl,
    maxConnections,
    applicationName: 'forumkit-mvp',
    connectTimeout: '5 seconds',
    transformResultNames: Str.snakeToCamel,
    transformQueryNames: Str.camelToSnake,
  });

/** Loads `migrations/<id>_<name>.sql` files. Migrations run from Bun scripts, never on app start. */
const loadMigrationSources = Effect.promise(async (): Promise<Record<string, string>> => {
  const dir = new URL('../../migrations/', import.meta.url);
  const sources: Record<string, string> = {};
  for await (const file of new Bun.Glob('*.sql').scan(dir.pathname)) {
    sources[file] = await Bun.file(new URL(file, dir)).text();
  }
  return sources;
});

export function splitSqlStatements(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

export const runMigrations = Effect.gen(function* () {
  const sources = yield* loadMigrationSources;
  const record: Record<string, Effect.Effect<void, unknown, SqlClient.SqlClient>> = {};
  for (const [file, text] of Object.entries(sources)) {
    const key = file.replace(/\.sql$/, '');
    record[key] = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // The driver uses the extended protocol, which accepts one command per
      // statement. Migration files avoid semicolons inside literals/bodies.
      for (const statement of splitSqlStatements(text)) {
        yield* sql.unsafe(statement);
      }
    });
  }
  return yield* Migrator.make({})({
    loader: Migrator.fromRecord(record),
    table: 'mvp_schema_migrations',
  });
});

export type SqlLayer = Layer.Layer<SqlClient.SqlClient | PgClient.PgClient, unknown>;
