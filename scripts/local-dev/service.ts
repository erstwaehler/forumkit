import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { baseEnvironment, type Credentials, databaseUrl, stateDirectory } from './model';
import { json, readBirth, save, task } from './runtime';
import { telemetryEnvironment } from './telemetry';

const root = process.cwd();
const state = stateDirectory(root);
const [service, first, second, third] = Bun.argv.slice(2);
for (const port of [first, second, third].filter((p) => p !== undefined)) {
  if (!/^\d+$/.test(port) || Number(port) < 1024 || Number(port) > 65535)
    throw new Error('Invalid Prex port');
}
const stopSignal = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return Effect.sync(() => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  });
});
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      if (!service || !first)
        return yield* Effect.fail(new Error('Service and Prex ports required'));
      const c = yield* json<Credentials>(join(state, 'credentials.json'));
      const token = Bun.env['FK_LOCAL_TOKEN'];
      if (!token || Bun.env['FK_LOCAL_ROOT'] !== root || c.root !== root || c.version !== 2)
        return yield* Effect.fail(new Error('Use scripts/local-dev/run dev'));
      const env = {
        ...baseEnvironment(),
        FK_LOCAL_TOKEN: token,
        FK_LOCAL_ROOT: root,
        CARGO_TARGET_DIR: join(state, 'target'),
        CARGO_PROFILE_DEV_DEBUG: '0',
      };
      // FK-003D: OTLP export only after the explicit per-worktree opt-in (`just dev-telemetry on`), Rust services only.
      if (service === 'core' || service === 'solver' || service === 'mailer')
        Object.assign(env, yield* telemetryEnvironment(state));
      let args: string[];
      switch (service) {
        case 'core':
          Object.assign(env, {
            CORE_DATABASE_URL: databaseUrl(c, 'core', 'app'),
            CORE_GRPC_BIND: `127.0.0.1:${first}`,
            CORE_HTTP_BIND: `127.0.0.1:${second}`,
          });
          args = [
            'cargo',
            'watch',
            '--no-vcs-ignores',
            '--delay',
            '1',
            '-w',
            'crates',
            '-w',
            'services/core',
            '-w',
            'proto',
            '-x',
            'run --locked -p forumkit-core',
          ];
          break;
        case 'identity':
          Object.assign(env, {
            IDENTITY_DATABASE_URL: databaseUrl(c, 'identity', 'app'),
            IDENTITY_HTTP_HOST: '127.0.0.1',
            IDENTITY_HTTP_PORT: first,
            BETTER_AUTH_SECRET: c.authSecret,
            BETTER_AUTH_URL: `http://127.0.0.1:${first}`,
            TRUSTED_ORIGIN: `http://127.0.0.1:${second ?? first}`,
          });
          args = ['bun', '--no-env-file', '--watch', 'services/identity/src/server.ts'];
          break;
        case 'web':
          Object.assign(env, {
            CORE_GRPC_URL: `127.0.0.1:${second}`,
            IDENTITY_URL: `http://127.0.0.1:${third}`,
          });
          args = [
            'bun',
            '--no-env-file',
            'node_modules/vite/bin/vite.js',
            '--config',
            'scripts/local-dev/vite.config.ts',
            '--host',
            '127.0.0.1',
            '--port',
            first,
            '--strictPort',
          ];
          break;
        case 'mailpit':
          args = [
            'mailpit',
            '--listen',
            `127.0.0.1:${second}`,
            '--smtp',
            `127.0.0.1:${first}`,
            '--database',
            join(state, 'mailpit.db'),
            '--disable-version-check',
            '--smtp-disable-rdns',
            '--smtp-allowed-recipients',
            '^[a-zA-Z0-9._+-]+@forumkit\\.invalid$',
            '--block-remote-css-and-fonts',
            '--quiet',
          ];
          break;
        case 'mailer':
          Object.assign(env, {
            EMAIL_SINK_HOST: '127.0.0.1',
            EMAIL_SINK_PORT: second,
            EMAIL_SINK_ADAPTER: 'native-mailpit',
            MAILER_GRPC_BIND: `127.0.0.1:${first}`,
          });
          args = [join(state, 'target/debug/forumkit-mailer')];
          break;
        case 'solver':
          Object.assign(env, { SOLVER_GRPC_BIND: `127.0.0.1:${first}` });
          args = [join(state, 'target/debug/forumkit-solver')];
          break;
        default:
          return yield* Effect.fail(new Error('Unknown local service'));
      }
      const log = yield* Effect.acquireRelease(
        task(() => open(join(state, 'logs', `${service}.log`), 'a', 0o600)),
        (f) => task(() => f.close()).pipe(Effect.orDie),
      );
      const child = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.spawn(args, { cwd: root, env, stdin: 'ignore', stdout: log.fd, stderr: log.fd }),
        ),
        (p) =>
          Effect.gen(function* () {
            if (p.exitCode !== null) return;
            p.kill('SIGTERM');
            yield* task(() => p.exited).pipe(
              Effect.timeout(10_000),
              Effect.catch(() => Effect.sync(() => p.kill('SIGKILL'))),
            );
          }),
      );
      // Record both wrapper and child. If the Prex worker or wrapper crashes, the surviving member proves group ownership.
      for (const [label, pid] of [
        ['wrapper', process.pid],
        ['child', child.pid],
      ] as const) {
        const stat = yield* readBirth(pid);
        yield* save(join(state, 'processes', `${service}-${label}.json`), {
          pid,
          birth: stat.birth,
          group: stat.group,
          token,
          root,
        });
      }
      console.info(`ForumKit ${service} started; log ${join(state, 'logs', `${service}.log`)}`);
      yield* Effect.raceFirst(
        stopSignal,
        task(async () => {
          const code = await child.exited;
          throw new Error(`${service} exited (${code}); inspect its worktree log`);
        }),
      );
    }),
  ),
);
