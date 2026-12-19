/**
 * Runtime configuration for the MVP demo. This milestone is local-only: the
 * loader fails closed for production, non-loopback databases or origins, weak
 * secrets, and databases that are not explicitly named as MVP databases.
 */
import { Redacted } from 'effect';

export interface MvpConfig {
  readonly appEnv: 'development' | 'test';
  readonly databaseUrl: Redacted.Redacted<string>;
  readonly databaseName: string;
  readonly baseUrl: URL;
  readonly authSecret: Redacted.Redacted<string>;
  readonly ticketSecret: Redacted.Redacted<string>;
}

export class ConfigError extends Error {
  readonly _tag = 'ConfigError';
}

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const databaseNamePattern = /^forumkit_mvp(_[a-z0-9]+)?$/;

export function isLoopbackHost(hostname: string): boolean {
  return loopbackHosts.has(hostname) || hostname.endsWith('.localhost');
}

export function validateDatabaseUrl(value: string | undefined): { url: string; name: string } {
  if (!value) throw new ConfigError('MVP_DATABASE_URL must be set (run `bun run db:setup`).');
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError('MVP_DATABASE_URL is not a valid URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new ConfigError('MVP_DATABASE_URL must use the postgres:// scheme.');
  }
  if (!isLoopbackHost(url.hostname)) {
    throw new ConfigError('MVP_DATABASE_URL must point to a loopback PostgreSQL server.');
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!databaseNamePattern.test(name)) {
    throw new ConfigError(
      'The MVP database name must start with forumkit_mvp (synthetic data only).',
    );
  }
  if (url.username === 'postgres') {
    throw new ConfigError('Use the dedicated MVP database role, not the postgres superuser.');
  }
  return { url: value, name };
}

function requireSecret(name: string, value: string | undefined): Redacted.Redacted<string> {
  if (!value || value.length < 32) {
    throw new ConfigError(
      `${name} must be set to at least 32 characters (run \`bun run db:setup\`).`,
    );
  }
  return Redacted.make(value);
}

/** String-only snapshot of the process environment. */
export function processEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(Bun.env))
    env[key] = value === undefined ? undefined : String(value);
  return env;
}

export function loadConfig(env: Record<string, string | undefined> = processEnv()): MvpConfig {
  const appEnv = env['APP_ENV'];
  if (appEnv === 'production') {
    throw new ConfigError('The ForumKit MVP demo refuses to start with APP_ENV=production.');
  }
  if (appEnv !== 'development' && appEnv !== 'test') {
    throw new ConfigError('APP_ENV must be development or test for the MVP demo.');
  }
  if (env['MVP_DEMO_MODE'] !== 'true') {
    throw new ConfigError('MVP_DEMO_MODE=true is required: this app only runs synthetic demos.');
  }
  const database = validateDatabaseUrl(env['MVP_DATABASE_URL']);
  let baseUrl: URL;
  try {
    baseUrl = new URL(env['MVP_BASE_URL'] ?? '');
  } catch {
    throw new ConfigError('MVP_BASE_URL must be a URL such as http://127.0.0.1:3410.');
  }
  if (!isLoopbackHost(baseUrl.hostname)) {
    throw new ConfigError('MVP_BASE_URL must be a loopback origin in this milestone.');
  }
  return {
    appEnv,
    databaseUrl: Redacted.make(database.url),
    databaseName: database.name,
    baseUrl,
    authSecret: requireSecret('MVP_AUTH_SECRET', env['MVP_AUTH_SECRET']),
    ticketSecret: requireSecret('MVP_TICKET_SECRET', env['MVP_TICKET_SECRET']),
  };
}

let cached: MvpConfig | undefined;

/** Lazily loads and caches the process configuration (read per request, not at import). */
export function getConfig(): MvpConfig {
  cached ??= loadConfig();
  return cached;
}
