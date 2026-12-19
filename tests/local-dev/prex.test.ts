import { expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Effect } from 'effect';
import { baseEnvironment, type Session } from '../../scripts/local-dev/model';
import { command, task } from '../../scripts/local-dev/runtime';

test.skipIf(!Bun.which('prex'))(
  'installed Prex safely rejects occupied ports and releases only its own leases',
  async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* Effect.acquireRelease(
            task(() => mkdtemp('/tmp/forumkit-prex-')),
            (dir) => task(() => rm(dir, { recursive: true, force: true })).pipe(Effect.orDie),
          );
          const config = join(directory, 'config');
          const state = join(directory, 'state');
          yield* task(() => mkdir(join(config, 'prex'), { recursive: true }));
          const env = { ...baseEnvironment(), XDG_CONFIG_HOME: config, XDG_STATE_HOME: state };
          const holder = yield* Effect.acquireRelease(
            Effect.sync(() =>
              Bun.serve({
                hostname: '127.0.0.1',
                port: 0,
                fetch: () => new Response('unrelated-holder'),
              }),
            ),
            (server) =>
              Effect.sync(() => {
                server.stop(true);
              }),
          );
          yield* task(() =>
            writeFile(
              join(config, 'prex/config.json'),
              JSON.stringify({ version: 1, ports: { min: holder.port, max: holder.port } }),
            ),
          );
          const args = [
            'prex',
            'start',
            '--name',
            'synthetic-lease-check',
            '--ports',
            '1',
            '--json',
            '--',
            'bun',
            '--no-env-file',
            '-e',
            "Bun.serve({hostname:'127.0.0.1',port:Number(Bun.env.PORT),fetch:()=>new Response('synthetic')})",
          ];
          const rejected = yield* command(args, {
            env,
            cwd: directory,
            quiet: true,
            timeout: 30_000,
          }).pipe(Effect.match({ onSuccess: () => false, onFailure: () => true }));
          expect(rejected).toBe(true);
          expect(
            yield* task(async () => (await fetch(`http://127.0.0.1:${holder.port}`)).text()),
          ).toBe('unrelated-holder');
          yield* task(() => rm(join(config, 'prex/config.json')));
          const session = JSON.parse(
            yield* command(args, { env, cwd: directory, quiet: true }),
          ) as Session;
          yield* Effect.addFinalizer(() =>
            command(['prex', 'stop', session.id, '--json'], {
              env,
              cwd: directory,
              quiet: true,
            }).pipe(Effect.ignore),
          );
          expect(session.cwd).toBe(directory);
          expect(session.name).toBe('synthetic-lease-check');
          const leaseDir = join(state, 'prex/ports');
          const sentinel = 'port-65535.json';
          yield* task(() =>
            writeFile(
              join(leaseDir, sentinel),
              JSON.stringify({
                version: 1,
                pid: process.pid,
                port: 65535,
                runId: 'unrelated-live-owner',
              }),
            ),
          );
          yield* command(['prex', 'stop', session.id, '--json'], {
            env,
            cwd: directory,
            quiet: true,
          });
          const records = yield* task(() => readdir(leaseDir));
          expect(records).toEqual([sentinel]);
          expect(
            yield* task(async () => (await fetch(`http://127.0.0.1:${holder.port}`)).text()),
          ).toBe('unrelated-holder');
        }),
      ),
    );
  },
  60_000,
);
