/**
 * Drops and recreates ONLY the MVP schemas (`mvp`, `auth`) in the configured
 * synthetic database (name must start with forumkit_mvp), after typed
 * confirmation. Pass --yes to skip the prompt (used by automated tests).
 */
import { Effect } from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import { loadConfig, processEnv } from '../src/server/config.server';
import { makeSqlLayer, runMigrations } from '../src/server/db.server';

const useTest = Bun.argv.includes('--test');
const config = loadConfig({
  ...processEnv(),
  MVP_DATABASE_URL: useTest ? Bun.env['MVP_TEST_DATABASE_URL'] : Bun.env['MVP_DATABASE_URL'],
});

if (!Bun.argv.includes('--yes')) {
  process.stdout.write(
    `This deletes ALL data in database "${config.databaseName}" (schemas mvp and auth).\nType the database name to confirm: `,
  );
  let answer = '';
  for await (const line of console) {
    answer = line.trim();
    break;
  }
  if (answer !== config.databaseName) {
    console.error('Confirmation did not match. Nothing was changed.');
    process.exit(1);
  }
}

const program = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP SCHEMA IF EXISTS mvp CASCADE`;
  yield* sql`DROP SCHEMA IF EXISTS auth CASCADE`;
  yield* sql`DROP TABLE IF EXISTS mvp_schema_migrations`;
  yield* runMigrations;
}).pipe(Effect.provide(makeSqlLayer(config, 2)));

await Effect.runPromise(program).catch((error: unknown) => {
  console.error('Reset failed:', error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});
console.info(
  `Reset and migrated ${config.databaseName}. Run \`bun run db:seed\` to add demo data.`,
);
