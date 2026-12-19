import { Effect } from 'effect';
import { loadConfig, processEnv } from '../src/server/config.server';
import { makeSqlLayer, runMigrations } from '../src/server/db.server';

const target = Bun.argv.includes('--test') ? 'MVP_TEST_DATABASE_URL' : 'MVP_DATABASE_URL';
const config = loadConfig({ ...processEnv(), MVP_DATABASE_URL: Bun.env[target] });

const program = runMigrations.pipe(
  Effect.tap((applied) =>
    Effect.sync(() =>
      console.info(
        applied.length === 0
          ? `Database ${config.databaseName} is up to date.`
          : `Applied ${applied.map(([id, name]) => `${id}_${name}`).join(', ')} to ${config.databaseName}.`,
      ),
    ),
  ),
  Effect.provide(makeSqlLayer(config, 2)),
);

await Effect.runPromise(program).catch((error: unknown) => {
  console.error('Migration failed:', error instanceof Error ? error.message : 'unknown error');
  process.exit(1);
});
