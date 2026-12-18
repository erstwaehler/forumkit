import { Effect } from 'effect';
import {
  baseEnvironment,
  type Credentials,
  databaseName,
  localHost,
  localPort,
  roleName,
  secret,
} from './model';
import { command, execute, redactText } from './runtime';
import { scramVerifier } from './scram';

const SERVICES = ['core', 'identity'] as const;
const KINDS = ['app', 'migrator'] as const;

// Identifiers are derived from a canonical root hash. Passwords never appear in SQL: roles are
// provisioned with SCRAM-SHA-256 verifiers computed here, so a statement log (log_statement=ddl
// or all) never holds a password. Verifiers are still sensitive and are redacted from diagnostics.
// Within the role transaction the server's statement logging is switched off where the admin role
// is allowed to do so. Administrators who cannot change it still never log a password.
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
      const verifier = scramVerifier(c.passwords[`${service}_${kind}`]);
      return `SELECT 'CREATE ROLE ${name}' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${name}') \\gexec
ALTER ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${verifier}';`;
    })
    .join('\n');
  return `BEGIN;
DO $$ BEGIN
  PERFORM set_config('log_statement', 'none', true);
  PERFORM set_config('log_min_error_statement', 'panic', true);
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
${roles}
COMMIT;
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
// Libpq reads PG* variables, ~/.pgpass and the service file. The admin and probe environments
// pin every one of them, so nothing inherited can redirect or authenticate a connection.
const pinned = {
  PGPASSFILE: '/nonexistent/forumkit-no-pgpass',
  PGSERVICEFILE: '/nonexistent/forumkit-no-pg-service',
  PGCONNECT_TIMEOUT: '5',
};
export function adminEnvironment(c: Credentials) {
  return {
    ...baseEnvironment(),
    ...pinned,
    PGHOST: localHost(c.admin.host),
    PGPORT: localPort(c.admin.port),
    PGUSER: c.admin.user,
    PGDATABASE: c.admin.database,
    ...(c.admin.password ? { PGPASSWORD: c.admin.password } : {}),
  };
}
const secrets = (c: Credentials) => [
  ...Object.values(c.passwords),
  c.authSecret,
  c.admin.password ?? '',
];
export const adminSql = (c: Credentials, input: string) =>
  command(['psql', '-X', '-w', '-q', '-v', 'ON_ERROR_STOP=1'], {
    env: adminEnvironment(c),
    input,
    quiet: true,
    redact: secrets(c),
    timeout: 30_000,
  });

const AUTHENTICATION_REJECTED =
  /password authentication failed|no password supplied|authentication failed|no pg_hba\.conf entry/i;
// Connects as a generated role to the application listener. `password` undefined sends none.
const probe = (c: Credentials, role: string, database: string, password: string | undefined) =>
  execute(['psql', '-X', '-w', '-At', '-v', 'ON_ERROR_STOP=1', '-c', 'SELECT current_user'], {
    env: {
      ...baseEnvironment(),
      ...pinned,
      PGHOST: c.app.host,
      PGPORT: localPort(c.admin.port),
      PGUSER: role,
      PGDATABASE: database,
      ...(password === undefined ? {} : { PGPASSWORD: password }),
    },
    quiet: true,
    timeout: 30_000,
  });

/**
 * Proves the application listener enforces the generated credentials for every worktree role:
 * the right password connects, and a wrong or missing password is rejected by the server (not by
 * a refused connection). This is the effective policy, so it covers trust rules, ident, host
 * lists and anything else in the server's pg_hba configuration that a catalog read could miss.
 */
export const verifyAuthentication = (c: Credentials) =>
  Effect.gen(function* () {
    for (const service of SERVICES)
      for (const kind of KINDS) {
        const role = roleName(c, service, kind);
        const database = databaseName(c, service);
        const accepted = yield* probe(c, role, database, c.passwords[`${service}_${kind}`]);
        if (accepted.code !== 0 || accepted.stdout.trim() !== role)
          return yield* Effect.fail(
            new Error(
              `Generated ${service} ${kind} role could not connect to the application listener ${c.app.host}:${c.admin.port}. Check listen_addresses and pg_hba rules for it.`,
            ),
          );
        for (const [label, password] of [
          ['wrong', secret()],
          ['missing', undefined],
        ] as const) {
          const refused = yield* probe(c, role, database, password);
          if (refused.code === 0)
            return yield* Effect.fail(
              new Error(
                `PostgreSQL accepted a ${label} password for a generated ${service} ${kind} role on ${c.app.host}:${c.admin.port}. The server does not enforce password authentication for this listener (for example a trust rule). Use scram-sha-256 for host connections.`,
              ),
            );
          if (!AUTHENTICATION_REJECTED.test(refused.stderr))
            return yield* Effect.fail(
              new Error(
                `Could not verify password enforcement for a generated ${service} ${kind} role: the ${label}-password probe failed for another reason.`,
              ),
            );
        }
      }
  });

// Containment after a failed policy check, so a role that may be reachable without its password
// is not left able to log in. Setup re-enables it when it is provisioned again.
const disableRoles = (c: Credentials) =>
  adminSql(
    c,
    SERVICES.flatMap((service) =>
      KINDS.map((kind) => `ALTER ROLE ${roleName(c, service, kind)} NOLOGIN;`),
    ).join('\n'),
  ).pipe(Effect.ignore);

export const bootstrap = (c: Credentials) =>
  Effect.gen(function* () {
    // This guard is checked before any DDL. Existing host must be loopback/socket only.
    const addresses = yield* command(['psql', '-X', '-w', '-At', '-c', 'SHOW listen_addresses'], {
      env: adminEnvironment(c),
      quiet: true,
      redact: secrets(c),
    });
    const listening = addresses.split(',').map((a) => a.trim());
    if (listening.some((a) => !['', 'localhost', '127.0.0.1', '::1'].includes(a))) {
      return yield* Effect.fail(
        new Error('Shared PostgreSQL must listen only on loopback or Unix sockets'),
      );
    }
    if (!listening.includes('localhost') && !listening.includes(c.app.host)) {
      return yield* Effect.fail(
        new Error(
          `PostgreSQL does not listen on ${c.app.host}. Set FK_LOCAL_APP_PGHOST to the loopback address it serves.`,
        ),
      );
    }
    yield* adminSql(c, bootstrapSql(c, 'core'));
    yield* adminSql(c, bootstrapSql(c, 'identity'));
    yield* verifyAuthentication(c).pipe(
      Effect.tapError(() => disableRoles(c)),
      Effect.mapError((error) => new Error(redactText(error.message, secrets(c)))),
    );
  });
