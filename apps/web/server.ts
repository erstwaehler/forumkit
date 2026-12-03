import { closeCoreServiceClients } from '@forumkit/sdk/core.server';
import { Effect } from 'effect';
import serverEntry from './dist/server/server.js';

const port = Number(Bun.env['PORT'] ?? 3000);
const hostname = Bun.env['HOST'] ?? '0.0.0.0';
const server = Bun.serve({
  hostname,
  port,
  fetch: serverEntry.fetch,
});

Effect.runSync(
  Effect.sync(() => console.info(JSON.stringify({ event: 'web.started', hostname, port }))),
);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    const shutdown = Effect.gen(function* () {
      yield* Effect.tryPromise({
        try: () => server.stop(),
        catch: () => new Error('Web server shutdown failed'),
      });
      yield* closeCoreServiceClients();
    });
    void Effect.runPromise(shutdown).catch(() => {
      console.error(JSON.stringify({ event: 'web.shutdown.failed' }));
      process.exitCode = 1;
    });
  });
}
