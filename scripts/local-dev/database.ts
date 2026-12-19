import { join } from 'node:path';
import { Cause, Effect, Exit } from 'effect';
import { Client } from 'pg';
import {
  appHost,
  baseEnvironment,
  type Credentials,
  databaseName,
  forumkitStateRoot,
  localHost,
  localPort,
  roleName,
  secret,
} from './model';
import { command, redactText } from './runtime';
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
ALTER ROLE ${name} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD '${verifier}';`;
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

// Where a probe failed: while connecting (including authentication and CONNECT privilege) or
// while running its statement. The same SQLSTATE can mean different things in each phase.
export type ProbePhase = 'connect' | 'statement';
export type ProbeFailure = { code?: string; message: string; phase: ProbePhase };

export type AuthenticationProbe =
  | { accepted: true; currentUser: string }
  | { accepted: false; code?: string; message: string; phase?: ProbePhase };

class PhaseError {
  constructor(
    readonly phase: ProbePhase,
    readonly error: unknown,
  ) {}
}

const databaseError = (error: unknown) => {
  if (error instanceof Error) {
    const code = (error as Error & { code?: unknown }).code;
    return { ...(typeof code === 'string' ? { code } : {}), message: error.message };
  }
  return { message: 'Unknown PostgreSQL connection failure' };
};

const PROBE_CONNECT_TIMEOUT_MS = 5_000;
const PROBE_QUERY_TIMEOUT_MS = 5_000;
const PROBE_CLOSE_TIMEOUT_MS = 2_000;

// The pg driver falls back to PG* environment variables (PGSSLNEGOTIATION, PGOPTIONS,
// PGREPLICATION, PGCLIENT_ENCODING, ...) for any option left falsy. The constructor resolves them
// synchronously, so hiding them only for its duration isolates the probe without leaking the
// change to concurrent code.
const withoutPostgresEnvironment = <A>(construct: () => A): A => {
  const hidden = Object.entries(process.env).filter(([key]) => key.startsWith('PG'));
  for (const [key] of hidden) delete process.env[key];
  try {
    return construct();
  } finally {
    for (const [key, value] of hidden) process.env[key] = value;
  }
};

// end() can wait on an unresponsive server; force the socket closed after a short grace period.
const closeProbeClient = (client: Client) =>
  Effect.promise(async () => {
    const closed = client.end().then(
      () => true,
      () => true,
    );
    const finished = await Promise.race([
      closed,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), PROBE_CLOSE_TIMEOUT_MS)),
    ]);
    if (!finished)
      (
        client as unknown as { connection?: { stream?: { destroy(): void } } }
      ).connection?.stream?.destroy();
  });

export type StatementProbe = { ok: true } | ({ ok: false } & ProbeFailure);

// Connects as a generated role over the PostgreSQL protocol so failures keep their SQLSTATE, and
// runs one simple-protocol query. An explicit password callback prevents ambient PGPASSWORD from
// being consulted; an empty callback result exercises a password-required exchange without reusing
// any process credential. Construction errors and connection or query timeouts become
// inconclusive failures, never defects; interruption is propagated.
const withProbeClient = <A>(
  c: Credentials,
  host: string,
  role: string,
  database: string,
  password: string | undefined,
  use: (client: Client) => Promise<A>,
): Effect.Effect<{ ok: true; value: A } | ({ ok: false } & ProbeFailure), never> =>
  Effect.gen(function* () {
    const result = yield* Effect.exit(
      Effect.acquireUseRelease(
        Effect.try({
          try: () =>
            withoutPostgresEnvironment(
              () =>
                new Client({
                  host,
                  port: Number(localPort(c.admin.port)),
                  user: role,
                  database,
                  password: async () => password ?? '',
                  ssl: false,
                  connectionTimeoutMillis: PROBE_CONNECT_TIMEOUT_MS,
                  query_timeout: PROBE_QUERY_TIMEOUT_MS,
                  application_name: 'forumkit-local-dev-auth-check',
                }),
            ),
          catch: (error) => new PhaseError('connect', error),
        }),
        (connected) =>
          Effect.tryPromise({
            try: async () => {
              try {
                await connected.connect();
              } catch (error) {
                throw new PhaseError('connect', error);
              }
              try {
                return await use(connected);
              } catch (error) {
                throw new PhaseError('statement', error);
              }
            },
            catch: (error) =>
              error instanceof PhaseError ? error : new PhaseError('connect', error),
          }),
        closeProbeClient,
      ),
    );
    if (Exit.isSuccess(result)) return { ok: true as const, value: result.value };
    if (Cause.hasInterruptsOnly(result.cause)) return yield* Effect.interrupt;
    const failure = Cause.squash(result.cause);
    const phase = failure instanceof PhaseError ? failure.phase : 'connect';
    const error = failure instanceof PhaseError ? failure.error : failure;
    return { ok: false as const, ...databaseError(error), phase };
  });

export const probeAuthentication = (
  c: Credentials,
  host: string,
  role: string,
  database: string,
  password: string | undefined,
): Effect.Effect<AuthenticationProbe, never> =>
  withProbeClient(c, host, role, database, password, async (client) => {
    const { rows } = await client.query<{ current_user: string }>('SELECT current_user');
    return rows[0]?.current_user ?? '';
  }).pipe(
    Effect.map(
      (result): AuthenticationProbe =>
        result.ok
          ? { accepted: true, currentUser: result.value }
          : {
              accepted: false,
              ...(result.code ? { code: result.code } : {}),
              message: result.message,
              phase: result.phase,
            },
    ),
  );

// Runs one statement as a generated role, for checks that need the server's SQLSTATE.
export const probeStatement = (
  c: Credentials,
  host: string,
  role: string,
  database: string,
  password: string,
  statement: string,
): Effect.Effect<StatementProbe, never> =>
  withProbeClient(c, host, role, database, password, async (client) => {
    await client.query(statement);
  }).pipe(
    Effect.map(
      (result): StatementProbe =>
        result.ok
          ? { ok: true }
          : {
              ok: false,
              ...(result.code ? { code: result.code } : {}),
              message: result.message,
              phase: result.phase,
            },
    ),
  );

// Server-side SQLSTATE 28P01 proves a supplied wrong password was rejected. With no supplied
// password, PostgreSQL's SCRAM challenge is proven by the driver's specific empty-password error;
// transport failures, timeouts, ACL errors and other startup failures remain inconclusive.
export const isAuthenticationRejection = (
  result: AuthenticationProbe,
  password: string | undefined,
) =>
  !result.accepted &&
  result.phase !== 'statement' &&
  (password === undefined
    ? result.message ===
      'SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a non-empty string'
    : result.code === '28P01');

export const ensureCleanupOnFailure = <A, E, R>(
  operation: Effect.Effect<A, E, R>,
  cleanup: Effect.Effect<void, never>,
) => operation.pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : cleanup)));

/**
 * Proves the application listener enforces the generated credentials for every worktree role:
 * the right password connects, and a wrong or missing password is rejected by the server (not by
 * a refused connection). This is the effective policy, so it covers trust rules, ident, host
 * lists and anything else in the server's pg_hba configuration that a catalog read could miss.
 */
export const verifyAuthentication = (c: Credentials, hosts: string[] = [c.app.host]) =>
  Effect.gen(function* () {
    for (const host of hosts)
      for (const service of SERVICES)
        for (const kind of KINDS) {
          const role = roleName(c, service, kind);
          const database = databaseName(c, service);
          const accepted = yield* probeAuthentication(
            c,
            host,
            role,
            database,
            c.passwords[`${service}_${kind}`],
          );
          if (!accepted.accepted || accepted.currentUser !== role)
            return yield* Effect.fail(
              new Error(
                `Generated ${service} ${kind} role could not connect to the application listener ${host}:${c.admin.port}. Check the managed cluster's listener and SCRAM rules.`,
              ),
            );
          for (const [label, password] of [
            ['wrong', secret()],
            ['missing', undefined],
          ] as const) {
            const refused = yield* probeAuthentication(c, host, role, database, password);
            if (refused.accepted)
              return yield* Effect.fail(
                new Error(
                  `PostgreSQL accepted a ${label} password for a generated ${service} ${kind} role on ${host}:${c.admin.port}. Password authentication is not enforced on this listener.`,
                ),
              );
            if (!isAuthenticationRejection(refused, password))
              return yield* Effect.fail(
                new Error(
                  `Could not verify password enforcement for a generated ${service} ${kind} role on ${host}: the ${label}-password probe failed for another reason.`,
                ),
              );
          }
        }
  });

const generatedRolePattern = '^fk_[a-f0-9]{24}_(core|identity)_(app|migrator)$';
const generatedRoles = (c: Credentials) =>
  SERVICES.flatMap((service) => KINDS.map((kind) => roleName(c, service, kind)));

const disableGeneratedRoles = (c: Credentials) =>
  adminSql(
    c,
    `DO $$ DECLARE role_name text; BEGIN
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname ~ '${generatedRolePattern}' LOOP
    EXECUTE format('ALTER ROLE %I NOLOGIN', role_name);
  END LOOP;
END $$;`,
  );

const disableWorktreeRoles = (c: Credentials) =>
  adminSql(
    c,
    `SELECT format('ALTER ROLE %I NOLOGIN', rolname)
FROM pg_roles WHERE rolname = ANY(ARRAY[${generatedRoles(c)
      .map((role) => `'${role}'`)
      .join(',')}])
\\gexec`,
  );

type ManagedClusterSettings = {
  dataDirectory: string;
  configFile: string;
  hbaFile: string;
  socketDirectories: string;
  port: string;
  listenAddresses: string;
  passwordEncryption: string;
  superuser: boolean;
};

const readManagedClusterSettings = (c: Credentials) =>
  Effect.gen(function* () {
    if (c.admin.database !== 'postgres')
      return yield* Effect.fail(
        new Error('Local setup must connect to the managed postgres database'),
      );
    const settingsText = yield* command(
      [
        'psql',
        '-X',
        '-w',
        '-At',
        '-c',
        `SELECT json_build_object(
          'dataDirectory', current_setting('data_directory'),
          'configFile', current_setting('config_file'),
          'hbaFile', current_setting('hba_file'),
          'socketDirectories', current_setting('unix_socket_directories'),
          'port', current_setting('port'),
          'listenAddresses', current_setting('listen_addresses'),
          'passwordEncryption', current_setting('password_encryption'),
          'superuser', (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)
        )`,
      ],
      { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
    );
    let settings: ManagedClusterSettings;
    try {
      settings = JSON.parse(settingsText);
    } catch {
      return yield* Effect.fail(new Error('Could not inspect the local PostgreSQL cluster safely'));
    }
    return settings;
  });

const expectedManagedClusterIdentity = (c: Credentials) => {
  const data = join(forumkitStateRoot(), 'postgres', 'data');
  const state = join(forumkitStateRoot(), 'postgres');
  return {
    dataDirectory: data,
    configFile: join(data, 'postgresql.conf'),
    hbaFile: join(data, 'pg_hba.conf'),
    socketDirectories: join(state, 'socket'),
    port: localPort(c.admin.port),
  };
};

const isManagedClusterIdentity = (c: Credentials, settings: ManagedClusterSettings) => {
  const expected = expectedManagedClusterIdentity(c);
  return (
    settings.dataDirectory === expected.dataDirectory &&
    settings.configFile === expected.configFile &&
    settings.hbaFile === expected.hbaFile &&
    settings.socketDirectories === expected.socketDirectories &&
    settings.port === expected.port &&
    settings.superuser
  );
};

const managedClusterIdentityError =
  'The admin connection is not the runner-managed PostgreSQL cluster. Existing clusters are not modified; use scripts/local-dev/host-postgres.sh.';

// This narrow identity check is safe for cleanup even when startup policy (for example HBA
// authentication) needs repair. Do not fold listener or HBA policy into this check.
export const verifyManagedClusterIdentity = (c: Credentials) =>
  Effect.gen(function* () {
    const settings = yield* readManagedClusterSettings(c);
    if (!isManagedClusterIdentity(c, settings))
      return yield* Effect.fail(new Error(managedClusterIdentityError));
  });

// Recheck identity in the same psql session immediately before a destructive statement. This
// closes the gap between a preliminary check and the database DROP if the port is rebound.
export const managedClusterGuardSql = (c: Credentials) => {
  const expected = expectedManagedClusterIdentity(c);
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const identityError = managedClusterIdentityError.replaceAll("'", "''");
  return `DO $forumkit_managed_cluster_guard$ BEGIN
  IF current_database() <> 'postgres'
    OR current_setting('data_directory') <> ${literal(expected.dataDirectory)}
    OR current_setting('config_file') <> ${literal(expected.configFile)}
    OR current_setting('hba_file') <> ${literal(expected.hbaFile)}
    OR current_setting('unix_socket_directories') <> ${literal(expected.socketDirectories)}
    OR current_setting('port') <> ${literal(expected.port)}
    OR NOT COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname=current_user), false)
  THEN RAISE EXCEPTION '${identityError}';
  END IF;
END $forumkit_managed_cluster_guard$;`;
};

const checkManagedHost = (c: Credentials) =>
  Effect.gen(function* () {
    const settings = yield* readManagedClusterSettings(c);
    if (!isManagedClusterIdentity(c, settings))
      return yield* Effect.fail(new Error(managedClusterIdentityError));
    if (settings.passwordEncryption !== 'scram-sha-256')
      return yield* Effect.fail(
        new Error('The managed PostgreSQL cluster must use SCRAM-SHA-256 password encryption'),
      );
    const configured = settings.listenAddresses.split(',').map((address) => address.trim());
    if (
      !configured.length ||
      configured.some((address) => !['127.0.0.1', '::1', 'localhost'].includes(address))
    )
      return yield* Effect.fail(
        new Error('The managed PostgreSQL cluster must listen only on loopback addresses'),
      );
    const hosts = [
      ...new Set(
        configured.flatMap((address) =>
          address === 'localhost' ? ['127.0.0.1', '::1'] : [address],
        ),
      ),
    ];
    if (!hosts.includes(appHost(c.app.host)))
      return yield* Effect.fail(
        new Error(`The managed PostgreSQL cluster does not listen on ${c.app.host}`),
      );
    return hosts;
  });

const requireScramPolicy = (c: Credentials, hosts: string[]) =>
  Effect.gen(function* () {
    const output = yield* command(
      [
        'psql',
        '-X',
        '-w',
        '-At',
        '-c',
        `SELECT json_build_object(
          'valid', NOT EXISTS (
            SELECT 1 FROM pg_hba_file_rules
            WHERE error IS NOT NULL OR (type LIKE 'host%' AND auth_method IS DISTINCT FROM 'scram-sha-256')
          ),
          'ipv4', EXISTS (
            SELECT 1 FROM pg_hba_file_rules
            WHERE type='host' AND database @> ARRAY['all'] AND user_name @> ARRAY['all']
              AND address='127.0.0.1' AND auth_method='scram-sha-256'
          ),
          'ipv6', EXISTS (
            SELECT 1 FROM pg_hba_file_rules
            WHERE type='host' AND database @> ARRAY['all'] AND user_name @> ARRAY['all']
              AND address='::1' AND auth_method='scram-sha-256'
          )
        )`,
      ],
      { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
    ).pipe(Effect.match({ onSuccess: (value) => value, onFailure: () => undefined }));
    let policy: { valid: boolean; ipv4: boolean; ipv6: boolean } | undefined;
    try {
      if (output) policy = JSON.parse(output);
    } catch {
      policy = undefined;
    }
    if (
      policy?.valid === true &&
      (!hosts.includes('127.0.0.1') || policy.ipv4) &&
      (!hosts.includes('::1') || policy.ipv6)
    )
      return;

    const contained = yield* disableGeneratedRoles(c).pipe(
      Effect.match({ onSuccess: () => true, onFailure: () => false }),
    );
    return yield* Effect.fail(
      new Error(
        `Could not prove SCRAM authentication for every managed loopback listener. ${contained ? 'All generated roles were set to NOLOGIN.' : 'The runner could not disable existing generated roles; they may still accept logins. Disable them manually.'} Existing database sessions may remain connected; stop them. Fix pg_hba.conf and rerun setup.`,
      ),
    );
  });

const assertManagedDatabaseNames = (c: Credentials) =>
  Effect.gen(function* () {
    const unmanaged = yield* command(
      [
        'psql',
        '-X',
        '-w',
        '-At',
        '-c',
        `SELECT datname FROM pg_database
         WHERE datallowconn AND datname NOT IN ('postgres','template0','template1')
           AND datname !~ '^fk_[a-f0-9]{24}_(core|identity)$'`,
      ],
      { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
    );
    if (unmanaged.trim())
      return yield* Effect.fail(
        new Error(
          'The managed PostgreSQL cluster contains a non-ForumKit database. Remove it or use a dedicated runner-managed cluster.',
        ),
      );
  });

const assertManagedDatabaseScope = (c: Credentials, requireWorktreeRoles = true) =>
  Effect.gen(function* () {
    const unsafe = yield* command(
      [
        'psql',
        '-X',
        '-w',
        '-At',
        '-c',
        `SELECT EXISTS (
          SELECT 1 FROM pg_database d
          CROSS JOIN LATERAL aclexplode(COALESCE(d.datacl, acldefault('d', d.datdba))) a
          WHERE a.grantee=0 AND a.privilege_type='CONNECT'
            AND (d.datname IN ('postgres','template1')
              OR d.datname ~ '^fk_[a-f0-9]{24}_(core|identity)$')
        )`,
      ],
      { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
    );
    if (unsafe.trim() === 't')
      return yield* Effect.fail(
        new Error('Generated roles can connect to a PostgreSQL system database; run setup again.'),
      );
    const roles = generatedRoles(c)
      .map((role) => `'${role}'`)
      .join(',');
    const crossAccess = yield* command(
      [
        'psql',
        '-X',
        '-w',
        '-At',
        '-c',
        `SELECT EXISTS (
          SELECT 1 FROM pg_roles r CROSS JOIN pg_database d
          WHERE r.rolname = ANY(ARRAY[${roles}]) AND d.datallowconn
            AND d.datname <> regexp_replace(r.rolname, '_(app|migrator)$', '')
            AND has_database_privilege(r.rolname, d.datname, 'CONNECT')
        )`,
      ],
      { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
    );
    if (crossAccess.trim() === 't')
      return yield* Effect.fail(
        new Error(
          'A generated role can connect outside its worktree databases; setup is required.',
        ),
      );
    if (requireWorktreeRoles) {
      const missingAccess = yield* command(
        [
          'psql',
          '-X',
          '-w',
          '-At',
          '-c',
          `SELECT EXISTS (
            SELECT 1 FROM unnest(ARRAY[${roles}]) AS role_name
            WHERE NOT EXISTS (
              SELECT 1 FROM pg_database d
              WHERE d.datname = regexp_replace(role_name, '_(app|migrator)$', '')
                AND has_database_privilege(role_name, d.datname, 'CONNECT')
            )
          )`,
        ],
        { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
      );
      if (missingAccess.trim() === 't')
        return yield* Effect.fail(
          new Error('A generated role cannot connect to its worktree database; run setup again.'),
        );
    }
  });

export const verifyManagedPostgres = (c: Credentials) =>
  Effect.gen(function* () {
    const hosts = yield* checkManagedHost(c);
    yield* requireScramPolicy(c, hosts);
  });

/** Fail closed before a service starts if state points at an unmanaged or unsafe database. */
export const verifyManagedDatabase = (c: Credentials) =>
  Effect.gen(function* () {
    yield* verifyManagedPostgres(c);
    yield* assertManagedDatabaseNames(c);
    yield* assertManagedDatabaseScope(c);
  });

export const bootstrap = (c: Credentials) =>
  Effect.gen(function* () {
    const hosts = yield* checkManagedHost(c);
    yield* requireScramPolicy(c, hosts);
    yield* assertManagedDatabaseNames(c);
    const active = yield* command(
      [
        'psql',
        '-X',
        '-w',
        '-At',
        '-c',
        `SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE usename = ANY(ARRAY[${generatedRoles(c)
            .map((role) => `'${role}'`)
            .join(',')}])
            AND pid <> pg_backend_pid())`,
      ],
      { env: adminEnvironment(c), quiet: true, redact: secrets(c) },
    );
    if (active.trim() === 't')
      return yield* Effect.fail(
        new Error('Generated role sessions are still active; stop this worktree before setup.'),
      );
    yield* adminSql(
      c,
      `REVOKE ALL ON DATABASE postgres, template1 FROM PUBLIC;
DO $$ DECLARE database_name text; role_name text; BEGIN
  FOR database_name IN SELECT datname FROM pg_database WHERE datname ~ '^fk_[a-f0-9]{24}_(core|identity)$' LOOP
    EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', database_name);
  END LOOP;
  FOR role_name IN SELECT rolname FROM pg_roles WHERE rolname ~ '${generatedRolePattern}' LOOP
    EXECUTE format('REVOKE ALL ON DATABASE postgres, template1 FROM %I', role_name);
  END LOOP;
END $$;`,
    );
    yield* disableWorktreeRoles(c);
    yield* adminSql(c, bootstrapSql(c, 'core'));
    yield* adminSql(c, bootstrapSql(c, 'identity'));
    yield* assertManagedDatabaseScope(c);
    let contained: boolean | undefined;
    const activationAndVerification = adminSql(
      c,
      `BEGIN;
${generatedRoles(c)
  .map((role) => `ALTER ROLE ${role} LOGIN;`)
  .join('\n')}
COMMIT;`,
    );
    const disableThisWorktree = Effect.exit(disableWorktreeRoles(c)).pipe(
      Effect.flatMap((exit) => {
        if (Exit.isSuccess(exit))
          return Effect.sync(() => {
            contained = true;
          });
        return Effect.sync(() => {
          contained = false;
          console.error(
            'Could not disable this worktree’s generated PostgreSQL roles after setup failed or was interrupted; they may still accept logins. Stop active database sessions and disable these roles manually.',
          );
        });
      }),
    );
    const checked = ensureCleanupOnFailure(
      activationAndVerification.pipe(Effect.flatMap(() => verifyAuthentication(c, hosts))),
      disableThisWorktree,
    );
    yield* checked.pipe(
      Effect.catch((error) => {
        const containment =
          contained === true
            ? ' This worktree’s generated roles were set to NOLOGIN.'
            : ' The runner could not confirm containment; stop active database sessions and disable this worktree’s generated roles manually.';
        return Effect.fail(
          new Error(
            `${redactText(error.message, secrets(c))}${containment} Existing database sessions may remain connected; stop them.`,
          ),
        );
      }),
    );
  });
