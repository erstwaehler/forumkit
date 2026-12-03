import { describe, expect, it } from 'bun:test';
import { Effect } from 'effect';
import { loadPostgresSslConfig } from './database';

describe('Identity PostgreSQL connection configuration', () => {
  it('does not require TLS for local development', () => {
    expect(
      Effect.runSync(
        loadPostgresSslConfig('postgres://identity@localhost/forumkit_identity', 'development'),
      ),
    ).toBeUndefined();
  });

  it('fails closed when production has no trusted CA path', () => {
    expect(() =>
      Effect.runSync(
        loadPostgresSslConfig(
          'postgres://identity@db.example.invalid/forumkit_identity',
          'production',
          undefined,
        ),
      ),
    ).toThrow('DATABASE_TLS_CA_FILE');
  });

  it('rejects URL TLS options that can replace the verified CA config', () => {
    expect(() =>
      Effect.runSync(
        loadPostgresSslConfig(
          'postgres://identity@db.example.invalid/forumkit_identity?sslmode=require',
          'production',
          '/etc/forumkit/database-ca.pem',
        ),
      ),
    ).toThrow('TLS options must use DATABASE_TLS_CA_FILE');
  });
});
