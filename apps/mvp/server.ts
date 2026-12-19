/** Production-build runner for local demos only (`bun run build && bun run start`). */
import { loadConfig } from './src/server/config.server';

const config = loadConfig(); // fails closed for production or non-loopback configuration
const entryPath: string = './dist/server/server.js';
const serverEntry = (await import(entryPath)).default as {
  fetch: (request: Request) => Promise<Response>;
};
const server = Bun.serve({
  hostname: config.baseUrl.hostname.replace(/^\[|\]$/g, ''),
  port: Number(config.baseUrl.port || 3410),
  fetch: serverEntry.fetch,
});
console.info(JSON.stringify({ event: 'mvp.started', url: config.baseUrl.origin }));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void server.stop().then(() => process.exit(0));
  });
}
