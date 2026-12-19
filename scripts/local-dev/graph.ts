import { Effect } from 'effect';
import { task } from './runtime';

// Compatibility with installed Prex 0.1.0 command scripts. Prex owns the outer
// session/process group. This scoped child only orders dependencies and watches exits.
const [profile, ...ports] = Bun.argv.slice(2);
const shutdown = Effect.callback<void>((resume) => {
  const stop = () => resume(Effect.void);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  return Effect.sync(() => {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  });
});
export const waitHttp = (url: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 120; attempt++) {
      const ready = yield* task(async () => {
        const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
        await response.arrayBuffer();
        return response.ok;
      }).pipe(Effect.catch(() => Effect.succeed(false)));
      if (ready) return;
      yield* Effect.sleep(250);
    }
    return yield* Effect.fail(
      new Error(`Readiness timeout: ${url}. Inspect worktree service logs.`),
    );
  });
if (import.meta.main)
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const children: Bun.Subprocess[] = [];
        const start = (name: string, args: (string | undefined)[]) =>
          Effect.gen(function* () {
            if (args.some((arg) => !arg))
              return yield* Effect.fail(new Error(`Missing ${name} ports`));
            const child = yield* Effect.acquireRelease(
              Effect.sync(() =>
                Bun.spawn(
                  [
                    'bun',
                    '--no-env-file',
                    'scripts/local-dev/service.ts',
                    name,
                    ...(args as string[]),
                  ],
                  { env: Bun.env, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
                ),
              ),
              (p) =>
                Effect.gen(function* () {
                  if (p.exitCode !== null) return;
                  p.kill('SIGTERM');
                  yield* task(() => p.exited).pipe(
                    Effect.timeout(12_000),
                    Effect.catch(() => Effect.sync(() => p.kill('SIGKILL'))),
                  );
                }),
            );
            children.push(child);
          });
        const ready = Effect.gen(function* () {
          if (profile === 'stack') {
            yield* start('core', [ports[2], ports[3]]);
            yield* waitHttp(`http://127.0.0.1:${ports[3]}/readyz`);
            yield* start('identity', [ports[1], ports[0]]);
            yield* waitHttp(`http://127.0.0.1:${ports[1]}/readyz`);
            yield* start('web', [ports[0], ports[2], ports[1]]);
            yield* waitHttp(`http://127.0.0.1:${ports[0]}/`);
          } else if (profile === 'core') {
            yield* start('core', [ports[0], ports[1]]);
            yield* waitHttp(`http://127.0.0.1:${ports[1]}/readyz`);
          } else if (profile === 'identity') {
            yield* start('identity', [ports[0]]);
            yield* waitHttp(`http://127.0.0.1:${ports[0]}/readyz`);
          } else if (profile === 'email') {
            yield* start('mailpit', [ports[0], ports[1]]);
            yield* waitHttp(`http://127.0.0.1:${ports[1]}/`);
            yield* start('mailer', [ports[2], ports[0]]);
          } else if (profile === 'solver') yield* start('solver', [ports[0]]);
          else return yield* Effect.fail(new Error('Unknown development profile'));
          console.info(`ForumKit ${profile} dependencies ready`);
          // Any wrapper exit terminates the graph; Prex then stops the complete process group.
          yield* task(async () => {
            const result = await Promise.race(
              children.map(async (child) => ({ pid: child.pid, code: await child.exited })),
            );
            throw new Error(
              `Local child ${result.pid} exited (${result.code}); inspect service logs`,
            );
          });
        });
        const childFailure = Effect.gen(function* () {
          while (true) {
            for (const child of children) {
              if (child.exitCode !== null)
                return yield* Effect.fail(
                  new Error(
                    `Local child ${child.pid} exited (${child.exitCode}); inspect service logs`,
                  ),
                );
            }
            yield* Effect.sleep(100);
          }
        });
        yield* Effect.raceFirst(shutdown, Effect.raceFirst(ready, childFailure));
      }),
    ),
  );
