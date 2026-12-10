import { readdir, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { adminSql, bootstrap } from './database';
import { waitHttp } from './graph';
import {
  baseEnvironment,
  type Credentials,
  databaseName,
  databaseUrl,
  instanceId,
  localHost,
  ownedSession,
  registryDirectory,
  roleName,
  type Session,
  secret,
  sessionEndpoints,
  stateDirectory,
} from './model';
import {
  command,
  directory,
  json,
  type ProcessRecord,
  save,
  task,
  verifiedProcess,
} from './runtime';

const root = await realpath(process.cwd());
const id = instanceId(root);
const state = stateDirectory(root);
const registry = registryDirectory();
const credentialsPath = join(state, 'credentials.json');
const metadataPath = join(state, 'instance.json');
type Metadata = {
  version: 1;
  root: string;
  id: string;
  token: string;
  profile: string;
  session?: Session;
  startedAt: string;
  phase: 'starting' | 'running' | 'stopped' | 'failed';
};
const load = () =>
  Effect.gen(function* () {
    const c = yield* json<Credentials>(credentialsPath);
    if (c.version !== 1 || c.root !== root || c.id !== id)
      return yield* Effect.fail(
        new Error('Worktree configuration mismatch; run setup in its canonical root'),
      );
    localHost(c.admin.host);
    return c;
  });
const prex = (...args: string[]) => command(['prex', ...args], { timeout: 195_000 });
const sessions = () =>
  Effect.gen(function* () {
    const all = JSON.parse(yield* prex('list', '--json')) as unknown[];
    return all.filter((s): s is Session => ownedSession(s, root, id)).map(sessionEndpoints);
  });
const maybeMetadata = () =>
  json<Metadata>(metadataPath).pipe(Effect.catch(() => Effect.succeed(undefined)));
const buildEnvironment = () => ({
  ...baseEnvironment(),
  CARGO_TARGET_DIR: join(state, 'target'),
  CARGO_PROFILE_DEV_DEBUG: '0',
});
const doctor = () =>
  Effect.gen(function* () {
    for (const [tool, args] of [
      ['bun', ['--version']],
      ['cargo', ['--version']],
      ['prex', ['--version']],
      ['psql', ['--version']],
      ['protoc', ['--version']],
      ['flock', ['--version']],
    ] as const) {
      if (!Bun.which(tool))
        return yield* Effect.fail(
          new Error(
            `Missing ${tool}; see docs/operations/local-development.md. No packages installed automatically.`,
          ),
        );
      const version = yield* command([tool, ...args]);
      if (tool === 'prex' && version !== '0.1.0')
        return yield* Effect.fail(
          new Error(`Prex ${version} is unverified. Install supported 0.1.0 explicitly.`),
        );
      console.info(`${tool}: ${version}`);
    }
  });
const setup = () =>
  Effect.gen(function* () {
    yield* doctor();
    for (const folder of [
      state,
      join(state, 'objects/core'),
      join(state, 'objects/solver'),
      join(state, 'jobs'),
      join(state, 'logs'),
      join(state, 'processes'),
      registry,
    ])
      yield* directory(folder);
    if ((yield* sessions()).length)
      return yield* Effect.fail(new Error('Stop this worktree before setup/migrations'));
    const existing = yield* task(() => Bun.file(credentialsPath).exists());
    const c = existing
      ? yield* load()
      : ({
          version: 1 as const,
          root,
          id,
          admin: {
            host: localHost(Bun.env['FK_LOCAL_PGHOST'] ?? join(registry, 'postgres/socket')),
            port: Bun.env['FK_LOCAL_PGPORT'] ?? '55432',
            user: Bun.env['FK_LOCAL_PGUSER'] ?? Bun.env['USER'] ?? '',
            database: 'postgres',
            ...(Bun.env['FK_LOCAL_PGPASSWORD'] ? { password: Bun.env['FK_LOCAL_PGPASSWORD'] } : {}),
          },
          passwords: {
            core_app: secret(),
            core_migrator: secret(),
            identity_app: secret(),
            identity_migrator: secret(),
          },
          authSecret: secret(),
        } satisfies Credentials);
    if (!/^\d+$/.test(c.admin.port))
      return yield* Effect.fail(new Error('Invalid local PostgreSQL port'));
    yield* save(credentialsPath, c);
    yield* command(['bun', 'install', '--frozen-lockfile']);
    yield* bootstrap(c);
    yield* command(['cargo', 'build', '--locked', '-p', 'forumkit-core'], {
      env: buildEnvironment(),
      timeout: 1_800_000,
    });
    yield* command([join(state, 'target/debug/forumkit-core'), 'migrate'], {
      env: {
        ...baseEnvironment(),
        CORE_MIGRATION_DATABASE_URL: databaseUrl(c, 'core', 'migrator'),
      },
    });
    yield* command(['bun', '--no-env-file', 'services/identity/src/migrate.ts'], {
      env: {
        ...baseEnvironment(),
        IDENTITY_MIGRATION_DATABASE_URL: databaseUrl(c, 'identity', 'migrator'),
        BETTER_AUTH_SECRET: c.authSecret,
        BETTER_AUTH_URL: 'http://127.0.0.1:3001',
        TRUSTED_ORIGIN: 'http://127.0.0.1:3000',
      },
    });
    yield* save(join(registry, `${id}.json`), { version: 1, root, id });
    console.info(
      `Setup complete: ${id}. Migrations run only by setup. Start: scripts/local-dev/run dev`,
    );
  });
const recoverProcesses = () =>
  Effect.gen(function* () {
    const files = yield* task(() => readdir(join(state, 'processes'))).pipe(
      Effect.catch(() => Effect.succeed([])),
    );
    const groups = new Set<number>();
    for (const file of files.filter((f) => f.endsWith('.json'))) {
      const record = yield* json<ProcessRecord>(join(state, 'processes', file));
      if (record.root === root && record.group > 1 && (yield* verifiedProcess(record)))
        groups.add(record.group);
    }
    for (const group of groups) {
      yield* Effect.sync(() => {
        try {
          process.kill(-group, 'SIGTERM');
        } catch {}
      });
    }
    // Recheck identity before escalating, never act on a recycled PID or unverified group.
    for (let attempt = 0; groups.size && attempt < 20; attempt++) {
      let alive = false;
      for (const file of files.filter((f) => f.endsWith('.json'))) {
        const record = yield* json<ProcessRecord>(join(state, 'processes', file));
        if (record.root === root && groups.has(record.group) && (yield* verifiedProcess(record)))
          alive = true;
      }
      if (!alive) break;
      yield* Effect.sleep(500);
    }
    for (const file of files.filter((f) => f.endsWith('.json'))) {
      const record = yield* json<ProcessRecord>(join(state, 'processes', file));
      if (record.root === root && groups.has(record.group) && (yield* verifiedProcess(record))) {
        yield* Effect.sync(() => {
          try {
            process.kill(-record.group, 'SIGKILL');
          } catch {}
        });
      }
    }
  });
const down = () =>
  Effect.gen(function* () {
    const ownership = yield* maybeMetadata();
    for (const s of yield* sessions()) {
      let recorded =
        ownership?.root === root && ownership.id === id && ownership.session?.id === s.id;
      if (
        !recorded &&
        ownership?.root === root &&
        ownership.id === id &&
        ownership.phase === 'starting'
      ) {
        const files = yield* task(() => readdir(join(state, 'processes'))).pipe(
          Effect.catch(() => Effect.succeed([])),
        );
        for (const file of files.filter((f) => f.endsWith('.json'))) {
          const record = yield* json<ProcessRecord>(join(state, 'processes', file));
          if (
            record.root === root &&
            record.token === ownership.token &&
            (yield* verifiedProcess(record))
          )
            recorded = true;
        }
      }
      if (!recorded)
        return yield* Effect.fail(
          new Error(
            `Session ${s.id} is named like ForumKit but has no matching ownership record; it was not stopped.`,
          ),
        );
      yield* prex('stop', s.id, '--json');
    }
    yield* recoverProcesses();
    const meta = yield* maybeMetadata();
    if (meta) {
      meta.phase = 'stopped';
      yield* save(metadataPath, meta);
    }
    console.info(`Stopped ForumKit ${id}; databases and shared PostgreSQL retained.`);
  });
const dev = (selection: string) =>
  Effect.gen(function* () {
    const profile = selection === 'web' ? 'stack' : selection;
    if (!['stack', 'core', 'identity', 'email', 'solver'].includes(profile))
      return yield* Effect.fail(new Error('Select stack, web, core, identity, email or solver'));
    yield* load();
    yield* doctor();
    const current = yield* sessions();
    if (current.length)
      return yield* Effect.fail(
        new Error(`This worktree already runs session ${current[0]?.id}. Use down first.`),
      );
    yield* recoverProcesses();
    if (['stack', 'core'].includes(profile)) {
      if (!Bun.which('cargo-watch'))
        return yield* Effect.fail(
          new Error(
            'Install cargo-watch 8.5.3 explicitly for Rust rebuilds. See local-development.md.',
          ),
        );
      yield* command(['cargo', 'build', '--locked', '-p', 'forumkit-core'], {
        env: buildEnvironment(),
        timeout: 1_800_000,
      });
    }
    if (profile === 'email' || profile === 'solver') {
      if (profile === 'email' && !Bun.which('mailpit'))
        return yield* Effect.fail(
          new Error(
            'Optional email profile requires native Mailpit 1.27.10. No SMTP fallback is allowed.',
          ),
        );
      yield* command(
        [
          'cargo',
          'build',
          '--locked',
          '-p',
          `forumkit-${profile === 'email' ? 'mailer' : 'solver'}`,
        ],
        { env: buildEnvironment(), timeout: 1_800_000 },
      );
    }
    const metadata: Metadata = {
      version: 1,
      root,
      id,
      token: secret(),
      profile,
      startedAt: new Date().toISOString(),
      phase: 'starting',
    };
    yield* save(metadataPath, metadata);
    const output = yield* command(
      ['prex', 'start', '--name', `forumkit-${id}-${profile}`, '--json', profile],
      {
        env: { ...baseEnvironment(), FK_LOCAL_TOKEN: metadata.token, FK_LOCAL_ROOT: root },
        timeout: 195_000,
      },
    ).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          yield* down();
          metadata.phase = 'failed';
          yield* save(metadataPath, metadata);
          console.error(
            `Startup failed; inspect ${join(state, 'logs')} and the Prex log reported above.`,
          );
        }).pipe(
          Effect.catch(() =>
            Effect.sync(() =>
              console.error('Startup recovery failed; run down and inspect the worktree logs.'),
            ),
          ),
        ),
      ),
    );
    const session: unknown = JSON.parse(output);
    if (!ownedSession(session, root, id))
      return yield* Effect.fail(
        new Error(
          'Prex session identity or endpoint policy mismatch; inspect local state before proceeding',
        ),
      );
    const mappedSession = sessionEndpoints(session);
    metadata.session = mappedSession;
    metadata.phase = 'running';
    yield* save(metadataPath, metadata);
    const web = mappedSession.urls.find((u) => u.name === 'web');
    yield* Effect.gen(function* () {
      for (const endpoint of mappedSession.urls) {
        if (endpoint.name === 'web') yield* waitHttp(`${endpoint.local}/`);
        if (endpoint.name === 'identity') yield* waitHttp(`${endpoint.local}/readyz`);
      }
      if (['stack', 'core'].includes(profile)) {
        const health = mappedSession.urls.find((u) => u.name === 'core');
        if (health) yield* waitHttp(`${health.local}/readyz`);
      }
    }).pipe(Effect.onError(() => down().pipe(Effect.ignore)));
    console.info(
      JSON.stringify({
        version: 1,
        id,
        root,
        profile,
        sessionId: session.id,
        previewUrl: web?.local ?? null,
        endpoints: mappedSession.urls,
        logs: join(state, 'logs'),
        startedAt: session.startedAt,
      }),
    );
  });
const status = () =>
  Effect.gen(function* () {
    const meta = yield* maybeMetadata();
    const live = yield* sessions();
    console.info(
      JSON.stringify({
        version: 1,
        id,
        root,
        state: live.length
          ? 'running'
          : meta?.phase === 'stopped'
            ? 'stopped'
            : meta
              ? 'stale'
              : 'not-started',
        sessions: live,
        logs: join(state, 'logs'),
      }),
    );
  });
const list = () =>
  Effect.gen(function* () {
    const entries = yield* task(() => readdir(registry)).pipe(
      Effect.catch(() => Effect.succeed([])),
    );
    for (const file of entries.filter((f) => /^[a-f0-9]{24}\.json$/.test(f))) {
      const entry = yield* json<{ root: string; id: string }>(join(registry, file));
      const canonicalId = yield* Effect.try(() => instanceId(entry.root)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (canonicalId !== entry.id) {
        console.error(`Skipped missing or moved worktree ${entry.id}`);
        continue;
      }
      console.info(
        yield* command(['bun', '--no-env-file', 'scripts/local-dev/cli.ts', 'status'], {
          cwd: entry.root,
        }),
      );
    }
  });
const clean = (confirmation: string | undefined) =>
  Effect.gen(function* () {
    if (confirmation !== `delete-${id}`)
      return yield* Effect.fail(
        new Error(`Destructive cleanup requires: scripts/local-dev/run clean delete-${id}`),
      );
    const c = yield* load();
    yield* down();
    for (const service of ['core', 'identity'] as const) {
      yield* adminSql(
        c,
        `DROP DATABASE IF EXISTS ${databaseName(c, service)} WITH (FORCE);\nDROP ROLE IF EXISTS ${roleName(c, service, 'app')};\nDROP ROLE IF EXISTS ${roleName(c, service, 'migrator')};`,
      );
    }
    yield* task(() => rm(state, { recursive: true, force: true }));
    yield* task(() => rm(join(registry, `${id}.json`), { force: true }));
    console.info(`Cleaned only ${id}`);
  });
const downAll = () =>
  Effect.gen(function* () {
    const entries = yield* task(() => readdir(registry)).pipe(
      Effect.catch(() => Effect.succeed([])),
    );
    for (const file of entries.filter((f) => /^[a-f0-9]{24}\.json$/.test(f))) {
      const entry = yield* json<{ root: string; id: string }>(join(registry, file));
      const canonicalId = yield* Effect.try(() => instanceId(entry.root)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      if (canonicalId !== entry.id) {
        console.error(`Skipped missing or moved worktree ${entry.id}`);
        continue;
      }
      if (entry.root === root) yield* down();
      else yield* command(['scripts/local-dev/run', 'down'], { cwd: entry.root });
    }
  });
const logs = () =>
  Effect.gen(function* () {
    const files = yield* task(() => readdir(join(state, 'logs')));
    for (const file of files.filter((f) => f.endsWith('.log'))) {
      console.info(`--- ${file} ---`);
      const content = yield* task(() => readFile(join(state, 'logs', file), 'utf8'));
      console.info(content.split('\n').slice(-80).join('\n'));
    }
  });
const [action = 'help', argument] = Bun.argv.slice(2);
try {
  const effect =
    action === 'setup'
      ? setup()
      : action === 'dev'
        ? dev(argument ?? 'stack')
        : action === 'down'
          ? down()
          : action === 'clean'
            ? clean(argument)
            : action === 'list'
              ? list()
              : action === 'status'
                ? status()
                : action === 'logs'
                  ? logs()
                  : action === 'doctor'
                    ? doctor()
                    : action === 'down-all'
                      ? downAll()
                      : Effect.sync(() =>
                          console.info(
                            'Usage: scripts/local-dev/run setup|dev [web|core|identity|email|solver]|status|list|logs|down|clean delete-<id>|down-all|doctor',
                          ),
                        );
  await Effect.runPromise(effect);
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Local runner failed');
  process.exitCode = 1;
}
