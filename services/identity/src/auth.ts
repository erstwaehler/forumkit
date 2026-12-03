import { requireAppEnvironment, requireProductionSecret } from '@forumkit/config/runtime';
import { betterAuth } from 'better-auth';
import type { Pool } from 'pg';

export function createAuth(database: Pool) {
  const environment = requireAppEnvironment(Bun.env['APP_ENV']);
  const secret = requireProductionSecret(
    environment,
    'BETTER_AUTH_SECRET',
    Bun.env['BETTER_AUTH_SECRET'],
  );
  const baseURL = Bun.env['BETTER_AUTH_URL'];
  const trustedOrigin = Bun.env['TRUSTED_ORIGIN'];

  if (!baseURL || !trustedOrigin) {
    throw new Error('BETTER_AUTH_URL and TRUSTED_ORIGIN must be set');
  }
  if (
    environment === 'production' &&
    (!baseURL.startsWith('https://') || !trustedOrigin.startsWith('https://'))
  ) {
    throw new Error('Production identity origins must use HTTPS');
  }

  return betterAuth({
    appName: 'ForumKit',
    baseURL,
    secret,
    database,
    trustedOrigins: [trustedOrigin],
    emailAndPassword: { enabled: false },
  });
}
