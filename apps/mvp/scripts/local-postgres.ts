/**
 * Local-only PostgreSQL helper for the ForumKit MVP demo.
 *
 * Runs a native PostgreSQL cluster under `apps/mvp/.local/postgres`, bound to
 * 127.0.0.1 only, with generated owner-only credentials. It never touches a
 * remote server, Docker, or the shared Compose databases.
 *
 * Binaries are taken from, in order: MVP_PG_BIN_DIR, `pg_ctl` on PATH, or the
 * optional `@embedded-postgres/<platform>` package installed by Bun.
 */
import { chmod, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Effect } from 'effect';
import { Client } from 'pg';

const appRoot = resolve(import.meta.dir, '..');
const localDir = join(appRoot, '.local');
const pgDir = join(localDir, 'postgres');
const dataDir = join(pgDir, 'data');
const runtimeLibDir = join(pgDir, 'lib');
const adminFile = join(pgDir, 'admin.json');
const envFile = join(appRoot, '.env.local');
const logFile = join(pgDir, 'postgres.log');

const port = Number(Bun.env['MVP_PG_PORT'] ?? 55439);
const appPort = Number(Bun.env['MVP_PORT'] ?? 3410);
const appRole = 'forumkit_mvp_app';
const databases = ['forumkit_mvp', 'forumkit_mvp_test'] as const;

class LocalPostgresError extends Error {
  readonly _tag = 'LocalPostgresError';
}

const randomSecret = (bytes = 32) =>
  Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('base64url');

const exists = (path: string) =>
  Effect.promise(() =>
    stat(path).then(
      () => true,
      () => false,
    ),
  );

interface Binaries {
  readonly binDir: string;
  readonly env: Record<string, string>;
}

const findBinaries = Effect.gen(function* () {
  const configured = Bun.env['MVP_PG_BIN_DIR'];
  if (configured) return { binDir: configured, env: {} } satisfies Binaries;
  const onPath = Bun.which('pg_ctl');
  if (onPath) return { binDir: dirname(onPath), env: {} } satisfies Binaries;

  const platformPackage = `@embedded-postgres/${process.platform}-${process.arch}`;
  const manifest = yield* Effect.try({
    try: () => Bun.resolveSync(`${platformPackage}/package.json`, appRoot),
    catch: () =>
      new LocalPostgresError(
        `No PostgreSQL binaries found. Install PostgreSQL 15+ (pg_ctl on PATH), set MVP_PG_BIN_DIR, or install the optional ${platformPackage} package.`,
      ),
  });
  const packageRoot = dirname(manifest);
  // The package normally creates library symlinks in a postinstall script.
  // Bun blocks untrusted lifecycle scripts, so mirror them into .local instead.
  const linksPath = join(packageRoot, 'native', 'pg-symlinks.json');
  if (yield* exists(linksPath)) {
    const links = JSON.parse(yield* Effect.promise(() => readFile(linksPath, 'utf8'))) as Array<{
      source: string;
      target: string;
    }>;
    yield* Effect.promise(() => mkdir(runtimeLibDir, { recursive: true }));
    for (const link of links) {
      const target = join(runtimeLibDir, link.target.split('/').at(-1) ?? '');
      if (!(yield* exists(target))) {
        yield* Effect.promise(() => symlink(join(packageRoot, link.source), target));
      }
    }
  }
  const libPath = [runtimeLibDir, join(packageRoot, 'native', 'lib')].join(':');
  return {
    binDir: join(packageRoot, 'native', 'bin'),
    env: { LD_LIBRARY_PATH: libPath, DYLD_LIBRARY_PATH: libPath },
  } satisfies Binaries;
});

const run = (binaries: Binaries, command: string, args: ReadonlyArray<string>, quiet = false) =>
  Effect.gen(function* () {
    const child = Bun.spawn([join(binaries.binDir, command), ...args], {
      env: { ...(Bun.env as Record<string, string | undefined>), ...binaries.env, LC_ALL: 'C' },
      stdout: quiet ? 'ignore' : 'inherit',
      stderr: quiet ? 'ignore' : 'inherit',
    });
    const code = yield* Effect.promise(() => child.exited);
    return code;
  });

interface AdminConfig {
  readonly superuser: string;
  readonly superuserPassword: string;
  readonly appPassword: string;
}

const readAdmin = Effect.promise(
  async () => JSON.parse(await readFile(adminFile, 'utf8')) as AdminConfig,
);

const ensureCluster = (binaries: Binaries) =>
  Effect.gen(function* () {
    if (yield* exists(join(dataDir, 'PG_VERSION'))) return;
    yield* Effect.promise(() => mkdir(pgDir, { recursive: true, mode: 0o700 }));
    yield* Effect.promise(() => chmod(localDir, 0o700));
    const admin: AdminConfig = {
      superuser: 'forumkit_mvp_admin',
      superuserPassword: randomSecret(),
      appPassword: randomSecret(),
    };
    yield* Effect.promise(() => writeFile(adminFile, JSON.stringify(admin), { mode: 0o600 }));
    const pwFile = join(pgDir, 'initdb.pw');
    yield* Effect.promise(() => writeFile(pwFile, admin.superuserPassword, { mode: 0o600 }));
    const code = yield* run(binaries, 'initdb', [
      '-D',
      dataDir,
      '-U',
      admin.superuser,
      '--auth=scram-sha-256',
      `--pwfile=${pwFile}`,
      '--encoding=UTF8',
      '--locale=C',
    ]);
    yield* Effect.promise(() => rm(pwFile, { force: true }));
    if (code !== 0) return yield* Effect.fail(new LocalPostgresError('initdb failed'));
  });

const isRunning = (binaries: Binaries) =>
  run(binaries, 'pg_ctl', ['-D', dataDir, 'status'], true).pipe(Effect.map((code) => code === 0));

const start = (binaries: Binaries) =>
  Effect.gen(function* () {
    if (yield* isRunning(binaries)) return;
    const code = yield* run(binaries, 'pg_ctl', [
      '-D',
      dataDir,
      '-l',
      logFile,
      '-w',
      '-o',
      `-c listen_addresses=127.0.0.1 -c port=${port} -c unix_socket_directories='' -c max_connections=60`,
      'start',
    ]);
    if (code !== 0) {
      return yield* Effect.fail(
        new LocalPostgresError(`PostgreSQL did not start. See ${logFile} (port ${port} in use?)`),
      );
    }
  });

const stop = (binaries: Binaries) =>
  Effect.gen(function* () {
    if (!(yield* isRunning(binaries))) return;
    yield* run(binaries, 'pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop']);
  });

const withAdmin = <A>(admin: AdminConfig, database: string, f: (client: Client) => Promise<A>) =>
  Effect.acquireUseRelease(
    Effect.tryPromise({
      try: async () => {
        const client = new Client({
          host: '127.0.0.1',
          port,
          user: admin.superuser,
          password: admin.superuserPassword,
          database,
        });
        await client.connect();
        return client;
      },
      catch: () => new LocalPostgresError('Could not connect to the local PostgreSQL server'),
    }),
    (client) =>
      Effect.tryPromise({
        try: () => f(client),
        catch: (error) =>
          new LocalPostgresError(`Local database setup failed: ${(error as Error).message}`),
      }),
    (client) => Effect.promise(() => client.end()),
  );

const provision = Effect.gen(function* () {
  const admin = yield* readAdmin;
  yield* withAdmin(admin, 'postgres', async (client) => {
    const role = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [appRole]);
    const escapedPassword = admin.appPassword.replaceAll("'", "''");
    if (role.rowCount === 0) {
      await client.query(`CREATE ROLE ${appRole} LOGIN PASSWORD '${escapedPassword}'`);
    } else {
      await client.query(`ALTER ROLE ${appRole} LOGIN PASSWORD '${escapedPassword}'`);
    }
    for (const database of databases) {
      const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [database]);
      if (found.rowCount === 0) {
        await client.query(`CREATE DATABASE ${database} OWNER ${appRole}`);
      }
      await client.query(`REVOKE ALL ON DATABASE ${database} FROM PUBLIC`);
      await client.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${database} TO ${appRole}`);
    }
  });
  const url = (database: string) =>
    `postgres://${appRole}:${encodeURIComponent(admin.appPassword)}@127.0.0.1:${port}/${database}`;
  const previous = yield* Effect.promise(() => readFile(envFile, 'utf8').catch(() => ''));
  const keep = (name: string) =>
    previous.match(new RegExp(`^${name}=(.+)$`, 'm'))?.[1] ?? randomSecret(36);
  const env = [
    '# Generated by `bun run db:setup` for the local synthetic ForumKit MVP demo.',
    '# Local-only values. Never reuse them anywhere else. Do not commit.',
    'APP_ENV=development',
    'MVP_DEMO_MODE=true',
    `MVP_BASE_URL=http://127.0.0.1:${appPort}`,
    `MVP_DATABASE_URL=${url('forumkit_mvp')}`,
    `MVP_TEST_DATABASE_URL=${url('forumkit_mvp_test')}`,
    `MVP_AUTH_SECRET=${keep('MVP_AUTH_SECRET')}`,
    `MVP_TICKET_SECRET=${keep('MVP_TICKET_SECRET')}`,
    '',
  ].join('\n');
  yield* Effect.promise(() => writeFile(envFile, env, { mode: 0o600 }));
  yield* Effect.promise(() => chmod(envFile, 0o600));
});

const command = Bun.argv[2] ?? 'setup';

const program = Effect.gen(function* () {
  const binaries = yield* findBinaries;
  switch (command) {
    case 'setup':
      yield* ensureCluster(binaries);
      yield* start(binaries);
      yield* provision;
      yield* Effect.sync(() =>
        console.info(
          `Local PostgreSQL ready on 127.0.0.1:${port}. Credentials written to apps/mvp/.env.local (owner-only).`,
        ),
      );
      return;
    case 'start':
      yield* ensureCluster(binaries);
      yield* start(binaries);
      yield* Effect.sync(() => console.info(`Local PostgreSQL running on 127.0.0.1:${port}.`));
      return;
    case 'stop':
      yield* stop(binaries);
      yield* Effect.sync(() => console.info('Local PostgreSQL stopped.'));
      return;
    case 'status': {
      const running = yield* isRunning(binaries);
      yield* Effect.sync(() =>
        console.info(running ? `running on 127.0.0.1:${port}` : 'not running'),
      );
      return;
    }
    default:
      return yield* Effect.fail(new LocalPostgresError(`Unknown command: ${command}`));
  }
});

await Effect.runPromise(program).catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : 'Local PostgreSQL command failed');
  process.exit(1);
});
