# Local development

## Native worktree runner

The native runner uses one host PostgreSQL server and separate databases, roles,
credentials, build outputs, Vite caches, objects and logs for every canonical Git
worktree root. Generated secrets, admin connection settings, locks and runtime
state live in a private XDG state tree, never inside a worktree (see
[Local state and credentials](#local-state-and-credentials)). The instance key is the first 24 hex digits of SHA-256 of that root.
Branch renames do not change the key. Moving a worktree creates a new instance;
clean its old resources before moving it. Use synthetic data only.

The supported baseline is Linux, Bun 1.4.4, Rust/Cargo 1.100.0, PostgreSQL 17.7,
Prex 0.1.0, cargo-watch 8.5.3, protoc and util-linux flock. Just is optional for the
direct script interface. Optional email uses Mailpit 1.27.10. The runner checks
Prex's exact version because its session JSON and lifecycle are part of the safety
boundary. Missing tools fail with an actionable error. It installs no system
packages, never uses sudo, and has no Docker dependency.

Install prerequisites explicitly using your distribution's package manager or
user-local tools. On NixOS, put PostgreSQL 17 client/server binaries, Bun, Rust,
protoc, Just, util-linux and cargo-watch in your development shell, pinning the
nixpkgs revision in your own flake lock. Use the runner's user-owned cluster
helper below; a system `services.postgresql` cluster is not a supported target.
Prex 0.1.0 and Mailpit 1.27.10 are separately pinned upstream binaries. No flake
or system configuration is changed by this task.

On ordinary Linux, a user-owned PostgreSQL installation also works. The tested
source build is PostgreSQL 17.7 from
`https://ftp.postgresql.org/pub/source/v17.7/postgresql-17.7.tar.bz2`, verified with
its adjacent `.sha256` file. Configure with a user-owned `--prefix`,
`--without-icu --without-readline --without-zlib`, then `make -j2` and
`make install`. Add its `bin` to PATH. Install the watcher explicitly with
`cargo install cargo-watch --version 8.5.3 --locked --root <user-directory> -j 2`.
Download Mailpit 1.27.10 from its tagged upstream release when testing email.
These are prerequisite instructions, not commands run implicitly by setup.

Initialize the dedicated, user-owned host cluster once:

```sh
scripts/local-dev/host-postgres.sh init
scripts/local-dev/host-postgres.sh start
scripts/local-dev/run doctor
scripts/local-dev/run setup
scripts/local-dev/run dev
```

The host helper uses `$XDG_STATE_HOME/forumkit/postgres`, defaulting to
`~/.local/state/forumkit/postgres`, port 55432, a mode-0700 socket directory,
peer socket authentication for the current Unix user, and SCRAM TCP passwords.
It never stops PostgreSQL. Do not initialize a second cluster for each worktree.
Setup refuses any PostgreSQL cluster that is not this runner-managed instance,
before it creates or changes databases and roles. This avoids changing the
authentication or access policy of a system or otherwise shared PostgreSQL
installation. `FK_LOCAL_PGHOST`, `FK_LOCAL_PGPORT`, `FK_LOCAL_PGUSER` and, if
needed, `FK_LOCAL_PGPASSWORD` can select an administrator connection to the
managed cluster, but the runner verifies its data directory, config, HBA file,
socket directory, port and superuser before acting. Inherited `PG*` variables,
`~/.pgpass` and the service file are ignored: the runner builds the environment
for every `psql` call itself. Admin connection details are saved in the
owner-only state tree. They are local development credentials, never cloud
credentials. Never point this tool at production data.

The admin connection and the application listener are separate settings. Generated
roles always connect over loopback TCP at the admin port, to `127.0.0.1` by
default. The managed cluster may listen on either or both loopback addresses;
setup checks SCRAM rules and probes correct, wrong and missing passwords on
every configured listener. Wildcard or non-loopback listeners are refused.

Setup installs locked Bun dependencies, disables this worktree's generated roles,
creates/reconciles them as `NOLOGIN`, creates the two databases, revokes PUBLIC
database/schema rights, verifies isolation, then enables and probes the generated
roles before running Core and Better Auth migrations separately. A failure during
provisioning leaves those roles disabled. Setup and the `dev` command reject
unmanaged databases in the dedicated cluster; generated roles cannot connect to
`postgres`, `template1` or another worktree's databases. Setup is repeatable and
retains credentials. Stop the worktree before rerunning migrations. Startup never
runs migrations.

Role passwords are never sent to PostgreSQL. Each role is provisioned with a
SCRAM-SHA-256 verifier computed by the runner (PBKDF2-HMAC-SHA-256, RFC 5802/7677;
see `scripts/local-dev/scram.ts`), so `log_statement = ddl` or `all` cannot capture
a password. Inside the role transaction the runner also turns statement logging off
for that transaction when the admin role is allowed to (it is for a superuser).
Where it is not, the verifier may be logged. A verifier cannot log in, but it allows
offline guessing, so treat server logs as sensitive. Verifiers are redacted from
runner diagnostics.

Setup reads `pg_hba_file_rules` before provisioning and requires valid SCRAM rules
for every configured loopback listener. It then connects as each generated role
and requires three outcomes: the right password works, a wrong password is rejected
with PostgreSQL SQLSTATE `28P01`, and a missing password is rejected with the same
server result. If the policy cannot be proven, generated roles are set to `NOLOGIN`;
if containment fails, setup reports that they may still accept logins and need
manual administrative action. The runner never edits the managed cluster's HBA file.

### Local state and credentials

State root: `$XDG_STATE_HOME/forumkit`. An empty or unset `XDG_STATE_HOME` means
`~/.local/state`; an override must be absolute. This is the same rule the
host PostgreSQL helper uses. Layout:

| Path | Content |
| --- | --- |
| `instances/<id>/credentials.json` | Admin settings, generated role passwords, Better Auth secret. Mode 0600. |
| `instances/<id>/setup.json` | Setup completion marker, separate from credentials. |
| `instances/<id>/{instance.json,processes,logs,objects,jobs,target}` | Runtime state and build output. |
| `locks/<id>.lock` | Stable per-worktree lock, outside the directory removed by `clean`. |
| `registry/<id>.json` | Canonical worktree root for `list` and `down-all`. |
| `postgres/` | Optional managed cluster from `host-postgres.sh`. |

The Vite cache is rebuildable and lives in `$XDG_CACHE_HOME/forumkit` instead, so
Vite can serve it while the state tree stays unservable. Generated state and cache
directories are created mode 0700 through no-follow handles and rejected if they
are symlinks or owned by someone else. The runner checks the generated
`forumkit/instances` cache ancestors before it creates the cache leaf. State files
are written atomically (exclusive temporary file, fsync,
rename) and are read only if they are private regular files owned by the current
user. Setup refuses a state root that is inside, or contains, any worktree of this
repository. The Vite configuration additionally denies `credentials.json`,
`setup.json`, `instance.json`, `operation.lock`, `.local-dev/**` and the whole state
tree. Defense in depth only: credentials are not placed under any served root.

Earlier revisions stored these files under `.local-dev/<id>` in the worktree, where
Vite's file serving could reach them. Run `scripts/local-dev/run setup` once. It
moves a valid, private, matching `credentials.json` to the state tree (marking
setup incomplete so it runs again), deletes the in-worktree copies and process
records, and rejects anything that is a symlink, group/world readable, for another
worktree, or has an unsupported admin host. `dev` refuses to start while
credentials remain in the worktree. Build output and logs left in `.local-dev/<id>`
hold no credentials; delete them when convenient. Rotate any credential that a
Vite dev server of the earlier revision could have served.

`scripts/local-dev/run setup` is retryable. It writes credentials, marks setup
incomplete, provisions and verifies the databases, migrates both, and only then
marks setup complete. `dev` requires the completed marker, so credentials left by a
failed setup never start a session. To correct saved admin settings (for example a
wrong password or port) without regenerating anything, set the new `FK_LOCAL_PG*`
values in the environment and run `setup --reconfigure-admin`. Generated role
passwords and the Better Auth secret are kept. Without that flag, saved settings win
and the runner says so. `setup --rotate-secrets` explicitly generates new role
passwords and a new Better Auth secret and re-provisions the roles. Passwords are
read only from the environment, never from arguments, and are never printed.

Until the integration change imports these recipes into the root Justfile, use:

```sh
just --justfile justfiles/local.just local-setup
just --justfile justfiles/local.just dev
just --justfile justfiles/local.just dev web
just --justfile justfiles/local.just dev core
just --justfile justfiles/local.just dev identity
just --justfile justfiles/local.just dev-list
just --justfile justfiles/local.just dev-logs
just --justfile justfiles/local.just dev-down
just --justfile justfiles/local.just dev-clean delete-<printed-instance-id>
just --justfile justfiles/local.just dev-down-all
```

The equivalent script actions are `setup`, `dev [stack|web|core|identity|email|solver]`,
`list`, `logs`, `down`, `clean delete-<instance-id>`, and `down-all`.
`status` emits JSON without secrets. `logs` prints the last 80 lines per service;
use `tail -F "${XDG_STATE_HOME:-$HOME/.local/state}"/forumkit/instances/<id>/logs/<service>.log` for continuous output. The default
and `web` profiles start Web, Identity and Core. Selecting Core or Identity starts
only that service. One profile may run per worktree at a time; stop it before
switching to email or Solver. A same-worktree double start fails without touching
the existing session. OS flock serializes mutations through `operation.lock` in the
private state tree and releases on process exit, so a crash cannot leave a permanent
stale runner lock. Interrupting the runner (Ctrl-C, SIGTERM) stops the commands it
started.

Prex's documented interface is local CLI and TOML, verified against
[configuration](https://prex.djl.foundation/docs/configuration/) and
[sessions](https://prex.djl.foundation/docs/sessions/). The runner uses
`prex start --name forumkit-<id>-<profile> --json <profile>`, `prex list --json`
and `prex stop <exact-session-id> --json` from the canonical root. Session ID,
root, scoped name and loopback URLs must agree before lifecycle actions. The installed 0.1.0 binary rejects the documented TOML service graph syntax,
although the current source checkout supports it. The executable config therefore
uses compatible version-1 command scripts with named ports. `graph.ts` performs
dependency ordering, bounded HTTP probes and child-exit supervision inside one
Prex-owned process group. This is a tested compatibility layer, not a second
mandatory supervisor. There is no hosted allocator API. Prex reserves the graph's port roles with exclusive
lease files and bound probes, releases probes immediately before listener
startup, and fails safely if an unrelated process wins a bind race. Never rely
on a pre-probed fixed port. Its five-role limit is respected: base stack four,
email three, Solver one. The runner never deletes Prex lease files itself.

No Tailscale, tunnel, wildcard callback or public preview is enabled. Every app,
gRPC, health and SMTP listener binds to `127.0.0.1`. Only the Web URL is labelled
as a browser preview; status includes internal loopback endpoints for diagnostics.
Identity's callback base and trusted origin use the session's exact allocated
ports. No actual OIDC provider or real school account is configured.

Core uses cargo-watch with explicit service paths and `--no-vcs-ignores` to avoid scanning parent-worktree ignore rules; Identity uses Bun watch and Web uses Vite HMR. Each
worktree owns `<state>/instances/<id>/target` and its Vite cache; dependency download and
compiler caches may be shared, writable outputs may not. Cargo defaults to one
build job and the dev profile with debug info disabled. Set `CARGO_BUILD_JOBS`
explicitly on larger hosts. Rebuilds retain the database and do not run migrations.
Core is prebuilt before Prex's bounded readiness window. The runner waits for Core
`/readyz`, Identity `/readyz` and Web `/`. Startup failures name the worktree logs;
Prex retains its own private session log as well. Startup has a 195-second outer
limit in addition to Prex's readiness and worker limits.

Every child command has a timeout. On timeout or interruption the runner sends
SIGTERM to the command's own process group, waits a bounded grace period,
escalates to SIGKILL, and returns only after the child is reaped and its group is
gone. A command that exits normally is never followed by a group kill, because it
may deliberately have started a worker (a Prex session). If Prex starts a session
but the following metadata write or readiness wait fails, the runner stops exactly
the session whose identity it verified for this invocation, reports the original
error, and reports a failed cleanup without hiding that error.

`down` preserves databases, objects, mail and logs. It stops matching ForumKit
sessions only, then recovers surviving owned process groups using Linux PID
birth time, group ID and random per-start environment tokens. Recycled PIDs and
unrelated processes are ignored. `status` reports a missing session after a crash
as stale. Run `down`, then `dev`, to recover. Prex reclaims stale port records only
when their owner has exited. The runner never uses `prex stop-all` and never
kills the shared PostgreSQL server.

`list` and `down-all` operate on every registered worktree with the code of the
worktree you invoked, never with the target's checked-out code. A registry file is
untrusted: it must name a canonical, existing directory whose derived key matches,
and the target's state path is recomputed rather than read. For a peer, `down-all`
runs this same controller as a subprocess under the peer's own lock, selected by
validated identifier, so switching a peer to a different branch or revision cannot
make `list` or `down-all` run that revision's scripts. Prex `list` and `stop` run
with a neutral working directory. A busy lock, a session without a matching
ownership record, or a failure in one worktree never stops the others from being
attempted, and no lock is removed or taken over. `down-all` prints a JSON summary
(`stopped`, `busy`, `conflict` or `failed` per worktree) and exits 0 when every
worktree is stopped, 73 when some were busy and none failed, and 1 when any
failed or conflicted. Run it again after the busy operation finishes.

`clean` requires the exact printed `delete-<id>` argument. It stops this worktree,
drops only its hash-derived databases and roles, and removes its local state and
registry entry. This is destructive synthetic-data cleanup. It does not remove
other worktrees or PostgreSQL. Prex's private historical session logs remain in
its own state directory and are not deleted by the runner.

The email profile runs a per-worktree native Mailpit and database-free Mailer.
Mailpit has no relay/forward configuration, no inherited `MP_*` settings, reverse
DNS and version checks are disabled, and only `@forumkit.invalid` recipients are
accepted by Mailpit. Mailer itself also accepts only a bare `local@forumkit.invalid`
recipient (a restricted local-part character set, no display name, comment, quoting,
list or control characters, and no CR/LF in the subject) and checks this before it
opens any SMTP connection. So a different local listener on the sink port never
receives a nonsynthetic recipient, whatever the sink itself would accept. Mailer
accepts either the existing Compose `mailpit:1025` sink or the explicit native
Mailpit adapter at loopback. Nothing enables SES or public SMTP.
The Mailer binary defaults its gRPC listener to `127.0.0.1`; Compose sets its
container-only bind explicitly.
Loopback ports are leased per worktree by Prex; Mailer does not authenticate that
the listener on its configured port is Mailpit, so another local process that
holds the leased port could capture the synthetic message and recipient. This is
accepted for synthetic development data only.
No mailbox is shared between worktrees. Treat loopback as private to the host,
not as authorization against other local Unix users.

The Solver profile still returns UNIMPLEMENTED for allocation. The bounded,
volatile queue and filesystem object helpers in `scripts/local-dev/adapters.ts`
are standalone local adapters with no AWS SDK or credentials. They are not wired
to production services, do not implement SQS durability, and do not implement an
allocation algorithm. An object is created exclusively: bytes go to a private
temporary file and are published under the final key with a hard link, so an
existing key is never overwritten, a final key is never visible half-written, and a
failed write removes only its own temporary file. Core and Solver object directories are separate. Optional
observability is off; no LGTM processes or collector access are required. A
future C collector interface must be integrated explicitly rather than inheriting
arbitrary cloud OTel settings.

For later root Justfile integration, rename existing Compose `dev`, `dev-email`,
and `dev-observe` to `dev-compose`, `dev-compose-email`, and `dev-compose-observe`,
then import `justfiles/local.just` and resolve its working-directory setting for
the root. This task intentionally leaves the root recipes and Compose unchanged.

## Native verification

Run `bun test tests/local-dev`, `just check`, and the explicit two-worktree
acceptance procedure described in "FK-003B verification" at the end of this page. Never run public
load tests. Existing Compose instructions follow and remain usable.

## Start the stack

```sh
just setup
just dev
```

`just setup` copies `.env.example` to ignored `.env` if needed, installs Bun dependencies from `bun.lock`, and fetches Cargo dependencies from `Cargo.lock`. The Compose stack includes PostgreSQL, a repeatable database-bootstrap job, Core and Identity migrations, Core, Identity, the TanStack web app and Traefik. Both migrations wait for PostgreSQL readiness and successful bootstrap completion. Open `http://forumkit.localhost:8080`; the development status screen makes a real native gRPC `GetServiceInfo` call and shows a bounded unavailable message if Core cannot be reached.

The local database listens only on `127.0.0.1:5432`. Web traffic enters through `127.0.0.1:8080`. Internal gRPC ports are not published. Example passwords are fixed placeholders for a local-only environment; do not reuse them outside that stack.

PostgreSQL does not automatically restart after a local startup failure. This
lets Compose report one actionable error instead of repeatedly restarting a
broken database container. Fix the reported cause, then rerun `just dev`.

Optional profiles:

```sh
just dev-email       # Adds Mailpit and the Mailer; mail is captured locally
just dev-observe     # Adds OTel Collector, Prometheus and Grafana
```

Mailpit UI is at `http://localhost:8025`; Grafana is at `http://localhost:3002`; Prometheus is at `http://localhost:9090`. All are loopback-only. Never change the local mail transport to a public SMTP host; production delivery is not implemented.

## Useful commands

| Command | Action |
| --- | --- |
| `just setup` | Prepare local environment and install dependencies |
| `just dev` | Build and run the core local Compose profile |
| `just dev-email` | Run Core profile plus local Mailpit and Mailer |
| `just dev-observe` | Run Core profile with optional observability |
| `just down` | Stop project profiles |
| `just build` | Build web and Rust workspace |
| `just check` | Lint, typecheck, Rust fmt/Clippy and Buf checks |
| `just test` | Run TypeScript and Rust unit tests |
| `just integration` | Start local PostgreSQL, reapply role boundaries, migrate, test Bun-to-Tonic gRPC and cross-database denial |
| `just generate` | Regenerate TypeScript Protobuf bindings and check Rust codegen |
| `just migrate` | Run Core and Identity migrations |
| `just logs` | Follow core profile logs |
| `just smoke` | Run Playwright and k6 against an explicit permitted URL |

`just smoke` requires `K6_BASE_URL`. It rejects non-local URLs unless `K6_AUTHORIZED_TARGET=true` is explicitly set. Never point it at public production systems. Browser and bounded k6 smoke tests also run against local targets in CI.

## Database boundaries

The `database-bootstrap` job reconciles separate `forumkit_core` and `forumkit_identity` databases, app and migration roles, schema ownership, and least-privilege grants. It is safe to rerun after an interrupted bootstrap and runs before either migration job. `just integration` runs it twice against the existing local volume, reapplies the database boundary revocations, and checks both cross-service database denials. If bootstrap fails, inspect its logs and rerun `just migrate`; removing `postgres-data` is a destructive last resort. Core migration ownership is in `crates/database/migrations`. Identity migrations are generated from Better Auth's schema. The Core service's idle pool has a bounded maximum and no periodic ping task so an idle server does not keep a pausable database awake.

In production, both Rust SQLx and Identity require `DATABASE_TLS_CA_FILE` and verify the PostgreSQL server certificate and hostname. Development and test connections use the local configuration without TLS. Production database URLs must not include `sslmode`, `sslcert`, `sslkey` or `sslrootcert`; those options could override node-postgres's verified CA settings.

`/livez` reports that the process is serving HTTP. `/readyz` reports that required startup checks and listeners completed. Readiness does not poll PostgreSQL after startup, so it remains independent of Aurora's idle pause behavior.

To reset the synthetic local database, stop the stack and remove the named `postgres-data` volume. This destroys local data. No production or remote DB command is part of Justfile.

## Shutdown and troubleshooting

Use Ctrl-C for foreground `just dev`; use `just down` to stop detached/test profiles. If ports conflict, update the local `.env` port values. If generated contracts differ, run `just generate` and commit the source plus generated TypeScript outputs. If the gRPC status view is unavailable, inspect Core migration and startup logs before increasing deadlines.

The development status route is only served with `APP_ENV=development`; it intentionally returns not found when `APP_ENV` is unset, invalid, or production. It is not a production health endpoint.

Buf compatibility checks use the fetched base branch. When that baseline contains no `.proto` files, the initial contract introduction has no previous API to compare; the check reports that case and automatically runs normally once the base branch contains contracts.

## FK-003B verification

Executed on Fedora 44 (15.6 GiB RAM) with Bun 1.4.4, Cargo 1.100.0, Prex 0.1.0,
PostgreSQL 17.7 (user-owned source build), cargo-watch 8.5.3, Mailpit 1.27.10 and
protoc 3.19.6. Two worktrees took part: the implementation checkout and a
disposable second checkout at `~/.cache/forumkit-validation` with a synthetic
database set. Only synthetic data, loopback listeners and the local PostgreSQL
server were used. Nothing was pushed, merged or deployed.

Automated, from the repository root (PostgreSQL, Mailpit and cargo-watch on `PATH`):

```sh
bun test --timeout 30000 tests/local-dev   # 59 tests, 10 files; live PostgreSQL tests skip without initdb/pg_ctl/psql
just check
just test
cargo audit && bun audit --audit-level=high
```

| Area | What the tests prove |
| --- | --- |
| Credential exposure | A real Vite dev server returns a synthetic credential canary under the previous configuration (positive control, HTTP 200) and never under the current one, across 40+ `/@fs`, raw, encoded, traversal and symlink routes (`vite-access.test.ts`). |
| Host validation | Comma lists, remote and ambiguous hosts, quotes, spaces, traversal and over-long socket paths are rejected; `127.0.0.1`, `::1` and one absolute socket path are accepted (`isolation.test.ts`). |
| Password enforcement and logging | Live throwaway-cluster tests cover SCRAM provisioning, wrong/missing passwords, trust HBA refusal, every loopback listener, managed-cluster identity, generated-role containment, unmanaged databases, active sessions, and secret-free server statement logs (`postgres.test.ts`). Probes speak the PostgreSQL protocol directly and require the server's SQLSTATE (`28P01` for a wrong password, `42501` for a denied database) or the SCRAM challenge for a missing password; connection refusals, timeouts and stalled queries are inconclusive, never a pass. The probe hides inherited `PG*` variables from the driver and bounds connect, query and close (`database-probe.test.ts`). Each failure records whether it happened while connecting or in the statement, so the acceptance run requires `42501` from the `CREATE SCHEMA` statement itself, not from a `CONNECT` denial. `clean` re-checks the managed cluster identity inside the same session as its `DROP` statements and refuses when the port reaches another cluster. These 9 tests skip when `initdb`, `pg_ctl` or `psql` is unavailable, and CI does not run them yet. |
| Setup and state | XDG symlink resolution, host-helper path parity, NUL-delimited worktree parsing, cache symlink boundaries, atomic private writes, incomplete setup ordering, retryable legacy cleanup and credential migration/rejection (`state.test.ts`). |
| Process lifecycle | A SIGTERM-ignoring child and its group are killed and reaped before the timeout returns, timeout races and interruption leave nothing running, and a normal exit does not touch a worker it started (`runtime.test.ts`). |
| Startup recovery | A metadata write failure stops exactly the verified session and keeps the original error, including when cleanup itself fails (`startup.test.ts`). |
| Peers | `list` and `down-all` never execute a peer worktree's files (`peer.test.ts`), stable busy locks remain held, multiple owned sessions fail closed, an unowned look-alike is never stopped, and invalid registry entries are skipped. Subprocess tests allow 30 seconds under loaded local/container builds. |
| Objects | Exclusive create, no overwrite, 24-way concurrent create has one winner, failed partial write removes only its own temporary file (`objects.test.ts`). |
| Mailer | A permissive local SMTP listener receives zero connections for nonsynthetic recipients and header-injection subjects, and one connection for a synthetic recipient (`cargo test -p forumkit-mailer`). |

Real two-stack runs against real Prex and PostgreSQL, from clean `setup`:

```sh
bun tests/local-dev/acceptance.ts <root-a> <root-b>
bun tests/local-dev/lifecycle.ts <root-b> --synthetic-local-only   # run from root-a
bun tests/local-dev/mail.ts <root-a> <root-b>                      # both on `dev email`
bun tests/local-dev/startup-failure.ts                             # no running session in this worktree
```

- Acceptance: eight distinct loopback ports, real Web SSR to Core gRPC in both
  worktrees, separate databases, roles and credentials, 24 forbidden
  cross-database connections denied, 16 wrong or missing password connections
  denied, runtime schema creation denied, credentials mode 0600 outside the
  worktree, duplicate starts rejected.
- Lifecycle: `setup` twice, a Vite HMR update, a cargo-watch rebuild with Core
  restart, SIGKILL of the owned Prex worker, stale status, `down`, restart; the peer
  stack stayed up throughout.
- Startup failure: `instance.json` is replaced by a directory as soon as the
  invocation records `starting`, before `prex start` returns, so the controller's own write fails after the session exists. The controller
  reports the original error, stops that session, and no session or process remains.
  The peer's session is untouched.
- Setup: a failed setup leaves the marker incomplete and `dev` refuses; correcting
  admin settings with `--reconfigure-admin` keeps the secret fingerprint, and
  `--rotate-secrets` changes it.
- `list` and `down-all` against a peer whose `cli.ts` and `run` were replaced with
  canaries stopped its real session without running either; the canary was not
  created.
- Mail: two Mailpit inboxes, each message reached only its own inbox, and a
  recipient outside `forumkit.invalid` was rejected.

Also run: `just integration` against an isolated Compose project with random
synthetic credentials (bootstrap, PostgreSQL boundaries, Core and Identity
migrations, native gRPC, cross-service denials), removed afterwards; Gitleaks
v8.30.1 with redaction over this branch's commits and changed files (no findings);
`cargo audit` and `bun audit` (no findings).

Not run: a full Compose image build of the service images; CI builds them.
The queue and object helpers remain standalone adapters, Solver remains
unimplemented, OIDC remains unconfigured, and observability remains optional.
