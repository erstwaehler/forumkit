import { Effect } from 'effect';
import { baseEnvironment, type Credentials, databaseName, localHost, roleName } from './model';
import { command } from './runtime';

// Identifiers are derived from a canonical root hash. Passwords are generated hex only.
export function bootstrapSql(c: Credentials, service: 'core' | 'identity') {
  const db = databaseName(c, service);
  const app = roleName(c, service, 'app');
  const migrator = roleName(c, service, 'migrator');
  const roles = (
    [
      ['app', app],
      ['migrator', migrator],
    ] as const
  )
    .map(([kind, name]) => {
      const password = c.passwords[`${service}_${kind}`];
      if (!/^[a-f0-9]{64}$/.test(password)) throw new Error('Invalid generated credential');
      return `SELECT 'CREATE ROLE ${name}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${name}') \\gexec
ALTER ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}';`;
    })
    .join('\n');
  return `${roles}
SELECT 'CREATE DATABASE ${db} OWNER ${migrator}' WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname='${db}') \\gexec
ALTER DATABASE ${db} OWNER TO ${migrator};
REVOKE ALL ON DATABASE ${db} FROM PUBLIC, ${app};
GRANT CONNECT ON DATABASE ${db} TO ${app};
\\connect ${db}
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA IF NOT EXISTS ${service} AUTHORIZATION ${migrator};
ALTER SCHEMA ${service} OWNER TO ${migrator};
REVOKE ALL ON SCHEMA ${service} FROM PUBLIC, ${app};
GRANT USAGE ON SCHEMA ${service} TO ${app};
REVOKE ALL ON ALL TABLES IN SCHEMA ${service} FROM PUBLIC, ${app};
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${service} TO ${app};
REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${service} FROM PUBLIC, ${app};
GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${service} TO ${app};
ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA ${service} REVOKE ALL ON TABLES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA ${service} REVOKE ALL ON SEQUENCES FROM PUBLIC;
ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA ${service} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${app};
ALTER DEFAULT PRIVILEGES FOR ROLE ${migrator} IN SCHEMA ${service} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${app};`;
}
export function adminEnvironment(c: Credentials) {
  return {
    ...baseEnvironment(),
    PGHOST: localHost(c.admin.host),
    PGPORT: c.admin.port,
    PGUSER: c.admin.user,
    PGDATABASE: c.admin.database,
    PGPASSWORD: c.admin.password ?? '',
    PGCONNECT_TIMEOUT: '5',
  };
}
export const adminSql = (c: Credentials, input: string) =>
  command(['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1'], {
    env: adminEnvironment(c),
    input,
    quiet: true,
    redact: [...Object.values(c.passwords), c.authSecret, c.admin.password ?? ''],
    timeout: 30_000,
  });
export const bootstrap = (c: Credentials) =>
  Effect.gen(function* () {
    // This guard is checked before any DDL. Existing host must be loopback/socket only.
    const addresses = yield* command(['psql', '-X', '-At', '-c', 'SHOW listen_addresses'], {
      env: adminEnvironment(c),
      quiet: true,
    });
    if (
      addresses.split(',').some((a) => !['', 'localhost', '127.0.0.1', '::1'].includes(a.trim()))
    ) {
      return yield* Effect.fail(
        new Error('Shared PostgreSQL must listen only on loopback or Unix sockets'),
      );
    }
    yield* adminSql(c, bootstrapSql(c, 'core'));
    yield* adminSql(c, bootstrapSql(c, 'identity'));
  });
