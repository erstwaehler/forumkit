/**
 * Better Auth for organizer accounts. Public signup is disabled; accounts are
 * created only by the local demo bootstrap (`bun run db:seed`), which refuses to
 * run outside demo mode. Tables live in the `auth` schema of the MVP database.
 */
import { betterAuth } from 'better-auth';
import { Redacted } from 'effect';
import { Pool } from 'pg';
import { getConfig, type MvpConfig } from './config.server';

export function createAuth(config: MvpConfig) {
  const pool = new Pool({
    connectionString: Redacted.value(config.databaseUrl),
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    options: '-c search_path=auth',
  });
  pool.on('error', () => {
    console.error(JSON.stringify({ event: 'mvp.auth.database.idle_connection_error' }));
  });
  const secure = config.baseUrl.protocol === 'https:';
  const auth = betterAuth({
    appName: 'ForumKit Demo',
    baseURL: config.baseUrl.origin,
    basePath: '/api/auth',
    secret: Redacted.value(config.authSecret),
    database: pool,
    trustedOrigins: [config.baseUrl.origin],
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 12,
      maxPasswordLength: 128,
    },
    session: { expiresIn: 60 * 60 * 12, updateAge: 60 * 60 },
    rateLimit: {
      enabled: true,
      storage: 'memory',
      window: 60,
      max: 60,
      customRules: { '/sign-in/email': { window: 60, max: 8 } },
    },
    advanced: {
      useSecureCookies: secure,
      cookiePrefix: 'fk-mvp',
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', secure },
    },
    telemetry: { enabled: false },
  });
  return { auth, pool };
}

let instance: ReturnType<typeof createAuth> | undefined;

export function getAuth() {
  instance ??= createAuth(getConfig());
  return instance.auth;
}
