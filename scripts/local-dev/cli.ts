import { readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { Effect, Exit } from 'effect';
import {
  adminSql,
  bootstrap,
  managedClusterGuardSql,
  verifyManagedClusterIdentity,
  verifyManagedDatabase,
  verifyManagedPostgres,
} from './database';
import { waitHttp } from './graph';
import {
  appHost,
  baseEnvironment,
  type Credentials,
  cacheDirectory,
  credentialsFile,
  databaseName,
  databaseUrl,
  forumkitStateRoot,
  instanceId,
  legacyStateDirectory,
  localHost,
  localPort,
  lockFile,
  metadataFile,
  ownedSession,
  registryDirectory,
  roleName,
  type Session,
  secret,
  sessionEndpoints,
  type Target,
  targetFor,
} from './model';
import { command, execute, json, type ProcessRecord, save, task, verifiedProcess } from './runtime';
import { startSession } from './startup';
import {
  beginSetup,
  completeSetup,
  ensureStateTree,
  legacyCredentialsPresent,
  migrateLegacyState,
  requireSetup,
} from './state';

// Trust model: this file is the controller. It only ever executes the code of the worktree the
// operator invoked. Other worktrees are lifecycle targets, identified by a validated registry
// entry and operated on with this controller's logic, never by running their checked-out scripts.
const root = await realpath(process.cwd());
const self = targetFor(root);
const { id } = self;
const registry = registryDirectory();
const PEER_BUSY = 73;
const PEER_CONFLICT = 74;

class OwnershipConflict extends Error {}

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
const load = (t: Target) =>
  Effect.gen(function* () {
    const c = yield* json<Credentials>(credentialsFile(t));
    if (c.version !== 2 || c.root !== t.root || c.id !== t.id)
      return yield* Effect.fail(
        new Error('Worktree configuration mismatch; run setup in its canonical root'),
      );
    yield* Effect.try(() => {
      localHost(c.admin.host);
      localPort(c.admin.port);
      appHost(c.app.host);
    });
    return c;
  });
// Prex list/stop address sessions by identifier and need no project directory. A neutral working
// directory means no worktree's files are consulted when acting on its sessions.
const prex = (...args: string[]) => command(['prex', ...args], { cwd: '/', timeout: 195_000 });
const sessions = (t: Target) =>
  Effect.gen(function* () {
    const all = JSON.parse(yield* prex('list', '--json')) as unknown[];
    return all.filter((s): s is Session => ownedSession(s, t.root, t.id)).map(sessionEndpoints);
  });
const maybeMetadata = (t: Target) =>
  json<Metadata>(metadataFile(t)).pipe(Effect.catch(() => Effect.succeed(undefined)));
const buildEnvironment = () => ({
  ...baseEnvironment(),
  CARGO_TARGET_DIR: join(self.state, 'target'),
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

const newPasswords = (): Credentials['passwords'] => ({
  core_app: secret(),
  core_migrator: secret(),
  identity_app: secret(),
  identity_migrator: secret(),
});
// Administrative connection settings come from the environment (never from arguments) so they
// are not visible in a process listing or shell history.
const adminSettings = () => {
  const host = localHost(
    Bun.env['FK_LOCAL_PGHOST'] || join(forumkitStateRoot(), 'postgres/socket'),
  );
  const user = Bun.env['FK_LOCAL_PGUSER'] || Bun.env['USER'] || '';
  if (!user) throw new Error('Set FK_LOCAL_PGUSER to the PostgreSQL administrator role');
  return {
    admin: {
      host,
      port: localPort(Bun.env['FK_LOCAL_PGPORT'] || '55432'),
      user,
      database: 'postgres',
      ...(Bun.env['FK_LOCAL_PGPASSWORD'] ? { password: Bun.env['FK_LOCAL_PGPASSWORD'] } : {}),
    },
    // The application listener is separate from the admin socket. IPv4 loopback by default.
    app: {
      host: appHost(Bun.env['FK_LOCAL_APP_PGHOST'] || (host.startsWith('/') ? '127.0.0.1' : host)),
    },
  };
};
const setup = (flags: string[]) =>
  Effect.gen(function* () {
    const unknown = flags.filter((f) => !['--reconfigure-admin', '--rotate-secrets'].includes(f));
    if (unknown.length) return yield* Effect.fail(new Error('Unknown setup option'));
    const reconfigure = flags.includes('--reconfigure-admin');
    const rotate = flags.includes('--rotate-secrets');
    yield* doctor();
    yield* ensureStateTree(self);
    if ((yield* sessions(self)).length)
      return yield* Effect.fail(new Error('Stop this worktree before setup/migrations'));
    const migrated = yield* migrateLegacyState(self);
    if (migrated !== 'none')
      console.info(
        `Earlier credentials inside the worktree were ${migrated === 'migrated' ? 'moved to private state and ' : ''}removed.`,
      );
    const existing = yield* task(() => Bun.file(credentialsFile(self)).exists());
    let c: Credentials = existing
      ? yield* load(self)
      : {
          version: 2,
          root,
          id,
          ...adminSettings(),
          passwords: newPasswords(),
          authSecret: secret(),
        };
    if (existing && reconfigure) {
      // Replace only the connection settings. Generated role passwords and the auth secret stay.
      c = { ...c, ...adminSettings() };
    } else if (existing && Bun.env['FK_LOCAL_PGPASSWORD']) {
      console.warn(
        'Saved admin settings were kept; FK_LOCAL_PG* values are ignored without --reconfigure-admin.',
      );
    }
    if (rotate) c = { ...c, passwords: newPasswords(), authSecret: secret() };
    // Invalidate setup before changing credentials. If this write fails, the old credentials and
    // completed marker remain intact; every later failure requires a successful setup retry.
    yield* beginSetup(self, c);
    yield* verifyManagedPostgres(c);
    yield* command(['bun', 'install', '--frozen-lockfile']);
    yield* bootstrap(c);
    yield* command(['cargo', 'build', '--locked', '-p', 'forumkit-core'], {
      env: buildEnvironment(),
      timeout: 1_800_000,
    });
    yield* command([join(self.state, 'target/debug/forumkit-core'), 'migrate'], {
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
    yield* completeSetup(self, join(registry, `${id}.json`), { version: 1, root, id });
    console.info(
      `Setup complete: ${id}. Migrations run only by setup. Start: scripts/local-dev/run dev`,
    );
  });
const recoverProcesses = (t: Target) =>
  Effect.gen(function* () {
    const records = join(t.state, 'processes');
    const read = Effect.gen(function* () {
      const files = yield* task(() => readdir(records)).pipe(
        Effect.catch(() => Effect.succeed([])),
      );
      const result: ProcessRecord[] = [];
      for (const file of files.filter((f) => f.endsWith('.json'))) {
        const record = yield* json<ProcessRecord>(join(records, file)).pipe(
          Effect.catch(() => Effect.succeed(undefined)),
        );
        if (record && record.root === t.root && record.group > 1) result.push(record);
      }
      return result;
    });
    const groups = new Set<number>();
    for (const record of yield* read) if (yield* verifiedProcess(record)) groups.add(record.group);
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
      for (const record of yield* read)
        if (groups.has(record.group) && (yield* verifiedProcess(record))) alive = true;
      if (!alive) break;
      yield* Effect.sleep(500);
    }
    for (const record of yield* read) {
      if (groups.has(record.group) && (yield* verifiedProcess(record))) {
        yield* Effect.sync(() => {
          try {
            process.kill(-record.group, 'SIGKILL');
          } catch {}
        });
      }
    }
  });
const down = (t: Target) =>
  Effect.gen(function* () {
    const ownership = yield* maybeMetadata(t);
    const active = yield* sessions(t);
    if (active.length > 1)
      return yield* Effect.fail(
        new OwnershipConflict(
          `Multiple ForumKit sessions are owned by ${t.id}; none were stopped. Resolve the ownership conflict first.`,
        ),
      );
    for (const s of active) {
      let recorded =
        ownership?.root === t.root && ownership.id === t.id && ownership.session?.id === s.id;
      if (
        !recorded &&
        ownership?.root === t.root &&
        ownership.id === t.id &&
        ownership.phase === 'starting'
      ) {
        const files = yield* task(() => readdir(join(t.state, 'processes'))).pipe(
          Effect.catch(() => Effect.succeed([])),
        );
        for (const file of files.filter((f) => f.endsWith('.json'))) {
          const record = yield* json<ProcessRecord>(join(t.state, 'processes', file)).pipe(
            Effect.catch(() => Effect.succeed(undefined)),
          );
          if (
            record &&
            record.root === t.root &&
            record.token === ownership.token &&
            (yield* verifiedProcess(record))
          )
            recorded = true;
        }
      }
      if (!recorded)
        return yield* Effect.fail(
          new OwnershipConflict(
            `Session ${s.id} is named like ForumKit but has no matching ownership record; it was not stopped.`,
          ),
        );
      yield* prex('stop', s.id, '--json');
    }
    yield* recoverProcesses(t);
    const meta = yield* maybeMetadata(t);
    if (meta) {
      meta.phase = 'stopped';
      yield* save(metadataFile(t), meta);
    }
    console.info(`Stopped ForumKit ${t.id}; databases and shared PostgreSQL retained.`);
  });
const dev = (selection: string) =>
  Effect.gen(function* () {
    const profile = selection === 'web' ? 'stack' : selection;
    if (!['stack', 'core', 'identity', 'email', 'solver'].includes(profile))
      return yield* Effect.fail(new Error('Select stack, web, core, identity, email or solver'));
    if (yield* legacyCredentialsPresent(self))
      return yield* Effect.fail(
        new Error(
          'Credentials from an earlier runner are inside the worktree. Run setup to move them.',
        ),
      );
    const credentials = yield* load(self);
    // Credentials alone are not enough: setup must have completed, including both migrations.
    yield* requireSetup(self);
    yield* verifyManagedDatabase(credentials);
    yield* doctor();
    const current = yield* sessions(self);
    if (current.length)
      return yield* Effect.fail(
        new Error(`This worktree already runs session ${current[0]?.id}. Use down first.`),
      );
    yield* recoverProcesses(self);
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
    yield* save(metadataFile(self), metadata);
    const markFailed = Effect.suspend(() => {
      metadata.phase = 'failed';
      return save(metadataFile(self), metadata);
    });
    const session = yield* startSession<Session>({
      start: command(['prex', 'start', '--name', `forumkit-${id}-${profile}`, '--json', profile], {
        env: { ...baseEnvironment(), FK_LOCAL_TOKEN: metadata.token, FK_LOCAL_ROOT: root },
        timeout: 195_000,
      }),
      verify: (output) => {
        try {
          const value: unknown = JSON.parse(output);
          return ownedSession(value, root, id) ? sessionEndpoints(value) : undefined;
        } catch {
          return undefined;
        }
      },
      commit: (mapped) =>
        Effect.gen(function* () {
          metadata.session = mapped;
          metadata.phase = 'running';
          yield* save(metadataFile(self), metadata);
          for (const endpoint of mapped.urls) {
            if (endpoint.name === 'web') yield* waitHttp(`${endpoint.local}/`);
            if (endpoint.name === 'identity') yield* waitHttp(`${endpoint.local}/readyz`);
          }
          if (['stack', 'core'].includes(profile)) {
            const health = mapped.urls.find((u) => u.name === 'core');
            if (health) yield* waitHttp(`${health.local}/readyz`);
          }
        }),
      // Only the verified session this invocation created, whatever the metadata file says.
      stopExact: (sessionId) =>
        Effect.gen(function* () {
          const stopped = yield* Effect.exit(prex('stop', sessionId, '--json'));
          const recovered = yield* Effect.exit(recoverProcesses(self));
          yield* Effect.exit(markFailed);
          if (Exit.isFailure(stopped)) return yield* Effect.fail(new Error('Session stop failed'));
          if (Exit.isFailure(recovered))
            return yield* Effect.fail(new Error('Process recovery failed'));
        }),
      stopUnverified: Effect.gen(function* () {
        yield* down(self);
        yield* markFailed;
      }),
      report: (message) => console.error(message),
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() =>
          console.error(
            `Startup failed; inspect ${join(self.state, 'logs')} and the Prex log reported above.`,
          ),
        ),
      ),
    );
    const web = session.urls.find((u) => u.name === 'web');
    console.info(
      JSON.stringify({
        version: 1,
        id,
        root,
        profile,
        sessionId: session.id,
        previewUrl: web?.local ?? null,
        endpoints: session.urls,
        logs: join(self.state, 'logs'),
        startedAt: session.startedAt,
      }),
    );
  });
const statusOf = (t: Target) =>
  Effect.gen(function* () {
    const meta = yield* maybeMetadata(t);
    const live = yield* sessions(t);
    return {
      version: 1,
      id: t.id,
      root: t.root,
      state: live.length
        ? 'running'
        : meta?.phase === 'stopped'
          ? 'stopped'
          : meta
            ? 'stale'
            : 'not-started',
      sessions: live,
      logs: join(t.state, 'logs'),
    };
  });

type RegistryEntry = { version: number; root: string; id: string };
/**
 * Registry files are untrusted input. An entry becomes a target only if it names a canonical,
 * existing directory whose derived instance key matches. Its state path is recomputed, never read.
 */
const registered = () =>
  Effect.gen(function* () {
    const entries = yield* task(() => readdir(registry)).pipe(
      Effect.catch(() => Effect.succeed([])),
    );
    const targets: Target[] = [];
    for (const file of entries.filter((f) => /^[a-f0-9]{24}\.json$/.test(f))) {
      const entryId = file.slice(0, 24);
      const entry = yield* json<RegistryEntry>(join(registry, file)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      const valid = yield* task(async () => {
        if (entry?.version !== 1 || entry.id !== entryId) return false;
        if (typeof entry.root !== 'string' || !isAbsolute(entry.root)) return false;
        if ((await realpath(entry.root)) !== entry.root) return false;
        if (!(await stat(entry.root)).isDirectory()) return false;
        return instanceId(entry.root) === entry.id;
      }).pipe(Effect.catch(() => Effect.succeed(false)));
      if (!entry || !valid) {
        console.error(`Skipped invalid, missing or moved worktree ${entryId}`);
        continue;
      }
      const target = yield* Effect.try({
        try: () => targetFor(entry.root),
        catch: () => undefined,
      });
      if (!target) {
        console.error(`Skipped missing or moved worktree ${entryId}`);
        continue;
      }
      targets.push(target);
    }
    return targets;
  });
const list = () =>
  Effect.gen(function* () {
    for (const t of yield* registered()) console.info(JSON.stringify(yield* statusOf(t)));
  });
const clean = (confirmation: string | undefined) =>
  Effect.gen(function* () {
    if (confirmation !== `delete-${id}`)
      return yield* Effect.fail(
        new Error(`Destructive cleanup requires: scripts/local-dev/run clean delete-${id}`),
      );
    const c = yield* load(self);
    yield* verifyManagedClusterIdentity(c);
    yield* down(self);
    for (const service of ['core', 'identity'] as const) {
      yield* adminSql(
        c,
        `${managedClusterGuardSql(c)}\nDROP DATABASE IF EXISTS ${databaseName(c, service)} WITH (FORCE);\nDROP ROLE IF EXISTS ${roleName(c, service, 'app')};\nDROP ROLE IF EXISTS ${roleName(c, service, 'migrator')};`,
      );
    }
    yield* task(() => rm(self.state, { recursive: true, force: true }));
    yield* task(() => rm(cacheDirectory(root), { recursive: true, force: true }));
    yield* task(() => rm(legacyStateDirectory(root), { recursive: true, force: true }));
    yield* task(() => rm(join(registry, `${id}.json`), { force: true }));
    console.info(`Cleaned only ${id}`);
  });

type DownResult = 'stopped' | 'busy' | 'conflict' | 'failed';
/**
 * Stops every registered worktree with this controller's own code. A peer is stopped by running
 * this same file as a subprocess under the peer's private lock, selected by validated identifier,
 * so nothing from the peer's current checkout is ever executed. One busy or failing peer never
 * prevents the others from being attempted, and no lock is removed.
 */
const downAll = () =>
  Effect.gen(function* () {
    const results: { id: string; result: DownResult }[] = [];
    for (const t of yield* registered()) {
      if (t.id === id) {
        const result = yield* down(self).pipe(
          Effect.match({
            onSuccess: (): DownResult => 'stopped',
            onFailure: (error): DownResult =>
              error instanceof OwnershipConflict ? 'conflict' : 'failed',
          }),
        );
        results.push({ id: t.id, result });
        continue;
      }
      const outcome = yield* Effect.exit(
        execute(
          [
            'flock',
            '--nonblock',
            '--conflict-exit-code',
            String(PEER_BUSY),
            '--no-fork',
            lockFile(t),
            process.execPath,
            '--no-env-file',
            import.meta.path,
            '__down-target',
            t.id,
          ],
          {
            cwd: root,
            env: { ...baseEnvironment(), FK_LOCAL_LOCK_HELD: '1' },
            timeout: 400_000,
            quiet: false,
          },
        ),
      );
      const code = Exit.isSuccess(outcome) ? outcome.value.code : -1;
      if (Exit.isSuccess(outcome) && outcome.value.stdout.trim())
        console.info(outcome.value.stdout.trim());
      results.push({
        id: t.id,
        result:
          code === 0
            ? 'stopped'
            : code === PEER_BUSY
              ? 'busy'
              : code === PEER_CONFLICT
                ? 'conflict'
                : 'failed',
      });
    }
    console.info(JSON.stringify({ version: 1, results }));
    for (const entry of results)
      if (entry.result !== 'stopped') console.error(`Not stopped: ${entry.id} (${entry.result})`);
    if (results.some((r) => r.result === 'failed' || r.result === 'conflict')) process.exitCode = 1;
    else if (results.some((r) => r.result === 'busy')) process.exitCode = PEER_BUSY;
  });
const downTarget = (targetId: string | undefined) =>
  Effect.gen(function* () {
    const target = (yield* registered()).find((t) => t.id === targetId);
    if (!target) return yield* Effect.fail(new Error('Unknown registered worktree'));
    yield* down(target).pipe(
      Effect.catch((error) =>
        error instanceof OwnershipConflict
          ? Effect.sync(() => {
              console.error(error.message);
              process.exitCode = PEER_CONFLICT;
            })
          : Effect.fail(error),
      ),
    );
  });
const logs = () =>
  Effect.gen(function* () {
    const files = yield* task(() => readdir(join(self.state, 'logs')));
    for (const file of files.filter((f) => f.endsWith('.log'))) {
      console.info(`--- ${file} ---`);
      const content = yield* task(() => readFile(join(self.state, 'logs', file), 'utf8'));
      console.info(content.split('\n').slice(-80).join('\n'));
    }
  });

const [action = 'help', ...rest] = Bun.argv.slice(2);
const argument = rest[0];
// Mutating actions hold this worktree's private lock for their whole run. The lock lives in
// the private state tree. flock releases it when the process exits, so a crash leaves no stale lock.
const MUTATING = new Set(['setup', 'dev', 'down', 'clean', 'down-all']);
const controller = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
try {
  if (MUTATING.has(action) && Bun.env['FK_LOCAL_LOCK_HELD'] !== '1') {
    await Effect.runPromise(ensureStateTree(self));
    const child = Bun.spawn(
      [
        'flock',
        '--nonblock',
        '--conflict-exit-code',
        String(PEER_BUSY),
        '--no-fork',
        lockFile(self),
        process.execPath,
        '--no-env-file',
        import.meta.path,
        ...Bun.argv.slice(2),
      ],
      {
        stdin: 'inherit',
        stdout: 'inherit',
        stderr: 'inherit',
        env: { ...Bun.env, FK_LOCAL_LOCK_HELD: '1' } as Record<string, string>,
      },
    );
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => child.kill(signal));
    const code = await child.exited;
    if (code === PEER_BUSY)
      console.error('Another local runner operation holds this worktree lock; try again later.');
    process.exit(code);
  }
  const effect =
    action === 'setup'
      ? setup(rest)
      : action === 'dev'
        ? dev(argument ?? 'stack')
        : action === 'down'
          ? down(self)
          : action === 'clean'
            ? clean(argument)
            : action === 'list'
              ? list()
              : action === 'status'
                ? statusOf(self).pipe(Effect.map((s) => console.info(JSON.stringify(s))))
                : action === 'logs'
                  ? logs()
                  : action === 'doctor'
                    ? doctor()
                    : action === 'down-all'
                      ? downAll()
                      : action === '__down-target'
                        ? downTarget(argument)
                        : Effect.sync(() =>
                            console.info(
                              'Usage: scripts/local-dev/run setup [--reconfigure-admin] [--rotate-secrets]|dev [web|core|identity|email|solver]|status|list|logs|down|clean delete-<id>|down-all|doctor',
                            ),
                          );
  await Effect.runPromise(effect, { signal: controller.signal });
} catch (error) {
  console.error(
    controller.signal.aborted
      ? 'Interrupted; child processes were stopped.'
      : error instanceof Error
        ? error.message
        : 'Local runner failed',
  );
  process.exitCode = controller.signal.aborted ? 130 : 1;
}
