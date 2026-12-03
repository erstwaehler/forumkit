import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { Pool } from 'pg';
import { createAuth } from './auth';

const keys = ['APP_ENV', 'BETTER_AUTH_SECRET', 'BETTER_AUTH_URL', 'TRUSTED_ORIGIN'] as const;
const previous = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of keys) previous.set(key, Bun.env[key]);
  Bun.env['APP_ENV'] = 'test';
  Bun.env['BETTER_AUTH_SECRET'] = 'synthetic-test-secret-with-at-least-thirty-two-characters';
  Bun.env['BETTER_AUTH_URL'] = 'http://identity.test.invalid';
  Bun.env['TRUSTED_ORIGIN'] = 'http://forumkit.test.invalid';
});

afterEach(() => {
  for (const key of keys) {
    const value = previous.get(key);
    if (value === undefined) delete Bun.env[key];
    else Bun.env[key] = value;
  }
  previous.clear();
});

describe('identity authentication configuration', () => {
  it('requires both the identity base URL and trusted origin', () => {
    delete Bun.env['TRUSTED_ORIGIN'];
    expect(() => createAuth({} as Pool)).toThrow('BETTER_AUTH_URL and TRUSTED_ORIGIN must be set');
  });

  it('requires HTTPS origins in production', () => {
    Bun.env['APP_ENV'] = 'production';
    Bun.env['BETTER_AUTH_SECRET'] = 'synthetic-test-secret-with-at-least-thirty-two-characters';
    expect(() => createAuth({} as Pool)).toThrow('Production identity origins must use HTTPS');
  });
});
