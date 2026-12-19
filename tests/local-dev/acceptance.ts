// Run only against two explicitly prepared synthetic local worktrees.
// This does not start/stop services or remove databases.
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { closeCoreServiceClients, getCoreServiceInfo } from '../../packages/sdk/src/core.server';
import { isAuthenticationRejection, probeAuthentication } from '../../scripts/local-dev/database';
import {
  baseEnvironment,
  type Credentials,
  databaseName,
  instanceId,
  roleName,
  type Session,
  secret,
  stateDirectory,
} from '../../scripts/local-dev/model';
import { command, json, task } from '../../scripts/local-dev/runtime';

const roots = Bun.argv.slice(2).map((root) => resolve(root));
if (roots.length !== 2 || roots[0] === roots[1])
  throw new Error('Pass two distinct, explicitly configured synthetic worktree roots');
await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => closeCoreServiceClients().pipe(Effect.ignore));
      const configurations: Credentials[] = [];
      const sessions: Session[] = [];
      for (const root of roots) {
        const state = stateDirectory(root);
        const c = yield* json<Credentials>(join(state, 'credentials.json'));
        assert.equal(c.version, 2);
        assert.equal(c.id, instanceId(root));
        assert.equal(c.root, root);
        // Secrets and runtime state live in private XDG state, never inside the worktree.
        assert.ok(!state.startsWith(`${root}/`), 'state must be outside the worktree');
        assert.equal(
          yield* task(() => Bun.file(join(root, '.local-dev', c.id, 'credentials.json')).exists()),
          false,
        );
        assert.equal((yield* task(() => stat(state))).mode & 0o777, 0o700);
        assert.equal(
          (yield* task(() => stat(join(state, 'credentials.json')))).mode & 0o777,
          0o600,
        );
        const status = JSON.parse(
          yield* command(['scripts/local-dev/run', 'status'], { cwd: root }),
        ) as { state: string; sessions: Session[] };
        assert.equal(status.state, 'running');
        assert.equal(status.sessions.length, 1);
        const session = status.sessions[0];
        assert.ok(session);
        configurations.push(c);
        sessions.push(session);
        const web = session.urls.find((u) => u.name === 'web');
        assert.ok(web);
        const response = yield* task(() =>
          fetch(web.local, { signal: AbortSignal.timeout(30_000) }),
        );
        assert.equal(response.status, 200);
        const html = yield* task(() => response.text());
        assert.ok(html.includes('forumkit-core'), 'SSR Web must receive native Core service info');
        assert.ok(!html.includes('nicht erreichbar'), 'Web must not report unavailable');
        const coreEndpoints = session.urls.filter((u) => u.name === 'core');
        // The health port is first in the service graph, gRPC second.
        const grpc = coreEndpoints[1];
        assert.ok(grpc);
        Bun.env['APP_ENV'] = 'development';
        Bun.env['CORE_GRPC_URL'] = `127.0.0.1:${grpc.port}`;
        assert.equal((yield* getCoreServiceInfo()).serviceName, 'forumkit-core');
        const duplicate = yield* command(['scripts/local-dev/run', 'dev'], { cwd: root }).pipe(
          Effect.match({ onSuccess: () => false, onFailure: () => true }),
        );
        assert.equal(duplicate, true, 'same-worktree double start must fail');
      }
      assert.notEqual(sessions[0]?.id, sessions[1]?.id);
      const ports = sessions.flatMap((s) => s.urls.map((u) => u.port));
      assert.equal(new Set(ports).size, ports.length);
      assert.notEqual(configurations[0]?.passwords.core_app, configurations[1]?.passwords.core_app);
      assert.notEqual(stateDirectory(roots[0] ?? ''), stateDirectory(roots[1] ?? ''));
      const listeners = yield* command(['ss', '-ltnH']);
      for (const port of ports) {
        const lines = listeners.split('\n').filter((l) => l.split(/\s+/)[3]?.endsWith(`:${port}`));
        assert.ok(lines.length > 0);
        assert.ok(
          lines.every((l) => l.split(/\s+/)[3] === `127.0.0.1:${port}`),
          'internal ports must remain loopback',
        );
      }
      let denials = 0;
      let wrongPasswordDenials = 0;
      for (const owner of configurations) {
        for (const service of ['core', 'identity'] as const) {
          for (const kind of ['app', 'migrator'] as const) {
            const env = {
              ...baseEnvironment(),
              PGHOST: owner.app.host,
              PGPORT: owner.admin.port,
              PGUSER: roleName(owner, service, kind),
              PGPASSWORD: owner.passwords[`${service}_${kind}`],
              PGCONNECT_TIMEOUT: '3',
            };
            for (const target of configurations) {
              for (const targetService of ['core', 'identity'] as const) {
                const allowed = owner.id === target.id && service === targetService;
                const result = yield* probeAuthentication(
                  owner,
                  owner.app.host,
                  roleName(owner, service, kind),
                  databaseName(target, targetService),
                  owner.passwords[`${service}_${kind}`],
                );
                assert.equal(result.accepted, allowed, 'database connection isolation');
                if (!allowed) {
                  assert.equal(result.accepted ? undefined : result.code, '42501');
                  denials++;
                }
              }
            }
            // Wrong and missing passwords must be rejected by the server for every role.
            for (const password of [secret(), undefined]) {
              const refused = yield* probeAuthentication(
                owner,
                owner.app.host,
                roleName(owner, service, kind),
                databaseName(owner, service),
                password,
              );
              assert.equal(refused.accepted, false, 'wrong or missing password must be rejected');
              assert.ok(
                isAuthenticationRejection(refused, password),
                'the server must reject the password; transport failures are inconclusive',
              );
              wrongPasswordDenials++;
            }
            if (kind === 'app') {
              const ddl = yield* command(['psql', '-X', '-v', 'ON_ERROR_STOP=1'], {
                env: { ...env, PGDATABASE: databaseName(owner, service) },
                input: 'BEGIN; CREATE SCHEMA forbidden_runtime_schema; ROLLBACK;',
                quiet: true,
              }).pipe(Effect.match({ onSuccess: () => true, onFailure: () => false }));
              assert.equal(ddl, false, 'runtime role must not create schemas');
            }
          }
        }
      }
      for (const owner of configurations) {
        for (const service of ['core', 'identity'] as const)
          for (const kind of ['app', 'migrator'] as const) {
            for (const database of ['postgres', 'template1']) {
              const denied = yield* probeAuthentication(
                owner,
                owner.app.host,
                roleName(owner, service, kind),
                database,
                owner.passwords[`${service}_${kind}`],
              );
              assert.equal(
                denied.accepted,
                false,
                `generated role must not connect to ${database}`,
              );
              assert.equal(denied.accepted ? undefined : denied.code, '42501');
            }
          }
      }
      console.info(
        JSON.stringify({
          result: 'passed',
          worktrees: roots.length,
          sessions: sessions.map((s) => s.id),
          distinctPorts: ports.length,
          databaseConnectionDenials: denials,
          wrongOrMissingPasswordDenials: wrongPasswordDenials,
          webToCoreGrpc: 2,
          loopbackOnly: true,
          credentialsMode: '0600',
          duplicateStartsRejected: 2,
        }),
      );
    }),
  ),
);
