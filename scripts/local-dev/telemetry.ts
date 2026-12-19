/**
 * FK-003D: explicit, per-worktree opt-in that lets the native Rust services export traces to the optional local
 * observability stack (FK-003C, `just o11y dev up`). Off by default. The runner still never inherits OTel settings
 * from the shell: the only source is the owner-only marker `<state>/telemetry.json`, written by
 * `just dev-telemetry on` and removed by `just dev-telemetry off`.
 *
 * The marker stores the loopback endpoint and the PATH of FK-003C's git-ignored ingest token, never the token. The
 * token is read when a service starts and passed only as the OTLP authorization header. Endpoints other than
 * loopback HTTP are refused, so this cannot point development telemetry at a remote collector.
 */
import { existsSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { stateDirectory } from './model';
import { json, save, task } from './runtime';

export type TelemetryMarker = { version: 1; endpoint: string; tokenFile: string };

export const telemetryMarkerPath = (state: string) => join(state, 'telemetry.json');

const LOOPBACK = /^http:\/\/127\.0\.0\.1:(\d{4,5})$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{16,256}$/;

export function validEndpoint(endpoint: string): boolean {
  const port = LOOPBACK.exec(endpoint)?.[1];
  return port !== undefined && Number(port) >= 1024 && Number(port) <= 65535;
}

const readToken = (path: string) =>
  task(async () => {
    const handle = await open(path, 'r');
    try {
      const value = (await handle.readFile('utf8')).trim();
      if (!TOKEN.test(value))
        throw new Error('The observability ingest token has an unexpected format');
      return value;
    } finally {
      await handle.close();
    }
  });

/** OTLP settings for a Rust service, or nothing when the worktree has not opted in. Fails closed on a bad marker. */
export const telemetryEnvironment = (state: string) =>
  Effect.gen(function* () {
    const path = telemetryMarkerPath(state);
    if (!existsSync(path)) return {} as Record<string, string>;
    const marker = yield* json<TelemetryMarker>(path);
    if (marker.version !== 1 || !validEndpoint(marker.endpoint))
      return yield* Effect.fail(
        new Error('Invalid telemetry opt-in; run `just dev-telemetry off`'),
      );
    const token = yield* readToken(marker.tokenFile);
    return {
      OTEL_EXPORTER_OTLP_ENDPOINT: marker.endpoint,
      OTEL_EXPORTER_OTLP_HEADERS: `authorization=Bearer ${token}`,
    } as Record<string, string>;
  });

if (import.meta.main) {
  const root = process.cwd();
  const state = stateDirectory(root);
  const [action = 'status'] = Bun.argv.slice(2);
  const endpoint = `http://127.0.0.1:${Bun.env['O11Y_PORT_OTLP_HTTP'] ?? '24318'}`;
  const tokenFile = resolve(
    Bun.env['O11Y_DATA_DIR'] ?? join(root, 'infrastructure/observability/.data/dev'),
    'secrets/ingest-token',
  );
  const program = Effect.gen(function* () {
    if (!existsSync(state))
      return yield* Effect.fail(new Error('Run `just local-setup` before enabling telemetry'));
    switch (action) {
      case 'on': {
        if (!validEndpoint(endpoint))
          return yield* Effect.fail(new Error('O11Y_PORT_OTLP_HTTP must be a loopback port'));
        yield* readToken(tokenFile).pipe(
          Effect.mapError(() => new Error('No ingest token; run `just o11y dev up` first')),
        );
        yield* save(telemetryMarkerPath(state), { version: 1, endpoint, tokenFile });
        return `telemetry on: Core, Solver and Mailer export traces to ${endpoint} after their next start`;
      }
      case 'off':
        yield* task(() => rm(telemetryMarkerPath(state), { force: true }));
        return 'telemetry off';
      case 'status':
        return existsSync(telemetryMarkerPath(state)) ? 'telemetry on' : 'telemetry off';
      default:
        return yield* Effect.fail(new Error('usage: dev-telemetry on|off|status'));
    }
  });
  const exit = await Effect.runPromiseExit(program);
  if (exit._tag === 'Success') console.log(exit.value);
  else {
    console.error(String(exit.cause).split('\n')[0]);
    process.exit(1);
  }
}
