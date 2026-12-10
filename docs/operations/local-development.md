# Local development

## Native worktree runner

The native runner uses one host PostgreSQL server and separate databases, roles,
credentials, build outputs, Vite caches, objects and logs for every canonical Git
worktree root. The instance key is the first 24 hex digits of SHA-256 of that root.
Branch renames do not change the key. Moving a worktree creates a new instance;
clean its old resources before moving it. Use synthetic data only.

The supported baseline is Linux, Bun 1.4.4, Rust/Cargo 1.100.0, PostgreSQL 17.7,
Prex 0.1.0, cargo-watch 8.5.3, protoc and util-linux flock. Just is optional for the
direct script interface. Optional email uses Mailpit 1.27.10. The runner checks
Prex's exact version because its session JSON and lifecycle are part of the safety
boundary. Missing tools fail with an actionable error. It installs no system
packages, never uses sudo, and has no Docker dependency.

Install prerequisites explicitly using your distribution's package manager or
user-local tools. On NixOS, provision PostgreSQL 17 with `services.postgresql`,
loopback-only `settings.listen_addresses`, SCRAM host authentication and peer
local authentication. Add Bun, Rust, protoc, Just, util-linux and cargo-watch to
your development shell, pinning the nixpkgs revision in your own flake lock.
Prex 0.1.0 and Mailpit 1.27.10 are separately pinned upstream binaries. No flake or
system configuration is changed by this task.

On ordinary Linux, a user-owned PostgreSQL installation also works. The tested
source build is PostgreSQL 17.7 from
`https://ftp.postgresql.org/pub/source/v17.7/postgresql-17.7.tar.bz2`, verified with
its adjacent `.sha256` file. Configure with a user-owned `--prefix`,
`--without-icu --without-readline --without-zlib`, then `make -j2` and
`make install`. Add its `bin` to PATH. Install the watcher explicitly with
`cargo install cargo-watch --version 8.5.3 --locked --root <user-directory> -j 2`.
Download Mailpit 1.27.10 from its tagged upstream release when testing email.
These are prerequisite instructions, not commands run implicitly by setup.

For an explicit, user-owned shared host cluster:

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
For an existing local server, explicitly set `FK_LOCAL_PGHOST`,
`FK_LOCAL_PGPORT`, `FK_LOCAL_PGUSER`, and, if required, `FK_LOCAL_PGPASSWORD`
before the first setup. Only an absolute socket directory, `127.0.0.1`, or `::1`
is accepted. The server must report loopback-only listen addresses. Admin
connection details are saved in the owner-only worktree configuration. They are
local development credentials, never cloud credentials. Use a host where the
admin may create roles/databases, and do not point this tool at production data.
Socket admin connections still require the same server to accept app passwords
on loopback TCP at the configured port.

Setup installs locked Bun dependencies, creates/reconciles the four restricted
roles and two databases, revokes PUBLIC database/schema rights, then runs Core
and Better Auth migrations separately. It is repeatable and retains credentials.
Stop the worktree before rerunning migrations. Startup never runs migrations.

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
use `tail -F .local-dev/<id>/logs/<service>.log` for continuous output. The default
and `web` profiles start Web, Identity and Core. Selecting Core or Identity starts
only that service. One profile may run per worktree at a time; stop it before
switching to email or Solver. A same-worktree double start fails without touching
the existing session. OS flock serializes mutations and releases on process exit,
so a crash cannot leave a permanent stale runner lock.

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
worktree owns `.local-dev/<id>/target` and `vite-cache`; dependency download and
compiler caches may be shared, writable outputs may not. Cargo defaults to one
build job and the dev profile with debug info disabled. Set `CARGO_BUILD_JOBS`
explicitly on larger hosts. Rebuilds retain the database and do not run migrations.
Core is prebuilt before Prex's bounded readiness window. The runner waits for Core
`/readyz`, Identity `/readyz` and Web `/`. Startup failures name the worktree logs;
Prex retains its own private session log as well. Startup has a 195-second outer
limit in addition to Prex's readiness and worker limits.

`down` preserves databases, objects, mail and logs. It stops matching ForumKit
sessions only, then recovers surviving owned process groups using Linux PID
birth time, group ID and random per-start environment tokens. Recycled PIDs and
unrelated processes are ignored. `status` reports a missing session after a crash
as stale. Run `down`, then `dev`, to recover. Prex reclaims stale port records only
when their owner has exited. The runner never uses `prex stop-all` and never
kills the shared PostgreSQL server. The host registry records only this runner's
canonical worktree roots. `down-all` takes each worktree's own mutation lock.

`clean` requires the exact printed `delete-<id>` argument. It stops this worktree,
drops only its hash-derived databases and roles, and removes its local state and
registry entry. This is destructive synthetic-data cleanup. It does not remove
other worktrees or PostgreSQL. Prex's private historical session logs remain in
its own state directory and are not deleted by the runner.

The email profile runs a per-worktree native Mailpit and database-free Mailer.
Mailpit has no relay/forward configuration, no inherited `MP_*` settings, reverse
DNS and version checks are disabled, and only `@forumkit.invalid` recipients are
accepted. Mailer accepts either the existing Compose `mailpit:1025` sink or the
explicit native Mailpit adapter at loopback. Nothing enables SES or public SMTP.
No mailbox is shared between worktrees. Treat loopback as private to the host,
not as authorization against other local Unix users.

The Solver profile still returns UNIMPLEMENTED for allocation. The bounded,
volatile queue and filesystem object helpers in `scripts/local-dev/adapters.ts`
are standalone local adapters with no AWS SDK or credentials. They are not wired
to production services, do not implement SQS durability, and do not implement an
allocation algorithm. Core and Solver object directories are separate. Optional
observability is off; no LGTM processes or collector access are required. A
future C collector interface must be integrated explicitly rather than inheriting
arbitrary cloud OTel settings.

For later root Justfile integration, rename existing Compose `dev`, `dev-email`,
and `dev-observe` to `dev-compose`, `dev-compose-email`, and `dev-compose-observe`,
then import `justfiles/local.just` and resolve its working-directory setting for
the root. This task intentionally leaves the root recipes and Compose unchanged.

## Native verification

Run `bun test tests/local-dev`, `just check`, and the explicit two-worktree
acceptance procedure described in the evidence section below. Never run public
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

## FK-003B acceptance evidence, 2026-12-10

All native acceptance items below were executed on Fedora 44 with 15.6 GiB RAM.
The two Git worktrees were the implementation worktree and a disposable detached
worktree at `/home/jack/.cache/forumkit-validation`, both based on merged PR #2
at `7b9a05c`. No commit, push, deployment, merge or cloud change was performed.
A previous temporary validation worktree disappeared during the host restart;
the registry now skips missing/moved roots without stopping unrelated sessions.

- [x] Prerequisites and container-free setup. Bun 1.4.4, Cargo 1.100.0, Prex
  0.1.0, PostgreSQL 17.7, cargo-watch 8.5.3, Mailpit 1.27.10, protoc 3.19.6
  and util-linux flock 2.41.6 were checked. PostgreSQL was built under a user
  cache from the checksum-verified upstream source. Mailpit's Linux amd64 archive
  matched SHA-256 `5686314f7010da85f7f7266a3987399c19b64ccbb394f0bdfca5ee3228ea6837`.
  No sudo or system-package installation was used. Nix on this host could not
  create `/nix/store/.links`; the user-owned source installation was used instead.
- [x] Two concurrent stacks. Instance keys were `01fadeda88ef499d143f927c` and
  `823e7a328387761e091ce69e`; initial successful session IDs were
  `59f2d0987ee14873` and `1d3569a1f2894af7`. The executable acceptance check
  found eight distinct ports, two successful Web SSR-to-native-Core gRPC paths,
  separate database names/passwords and state paths, and mode-0600 credentials.
- [x] Negative checks. The two-worktree check tested all eight app/migration
  roles against both services in both worktrees: 24 forbidden connections were
  denied, eight intended connections succeeded, and runtime schema creation was
  denied. Both duplicate starts failed while retaining their sessions. Socket
  inspection confirmed every application port was loopback-only. Local tests
  reject remote admin hosts and SQL injection, remove inherited AWS/remote DB/
  SMTP settings, reject unrelated process ownership, bound the volatile queue,
  and reject object traversal/overwrite. An actual occupied port remained usable
  when Prex refused allocation; stopping a successful test session retained an
  unrelated live lease file. No real accounts or production targets were used.
- [x] Migrations and development reload. `lifecycle.ts` ran setup twice, received
  a Vite WebSocket HMR update after loading and changing the route module,
  observed a changed Rust binary after cargo-watch rebuilt it, and verified Core
  readiness after restart. Probe source changes were restored. Stopping the
  first worktree left the other worktree's Web and session ID unchanged.
- [x] Crash recovery and ownership. The lifecycle test SIGKILLed the exact owned
  Prex worker, observed stale status, ran `down`, and successfully restarted the
  stack while the peer remained usable. Logs/status commands were executed.
  `down-all` stopped registered ForumKit sessions while a separately started
  synthetic unrelated Prex session still served its response; that test session
  was then stopped by its exact ID. No global Prex stop command was used.
- [x] Compose compatibility and quality gates. The unchanged Compose definition
  rendered successfully through rootless Podman with the example local variables.
  The existing Compose Mailpit transport is covered by the Mailer unit test.
  `just check`, runner/test TypeScript checks, eight local Bun tests, the Mailer
  Rust test and `git diff --check` passed. A full Compose image-build/integration
  run was not performed; the compatibility evidence here is configuration
  validation and the transport unit test, not container-runtime parity.
- [x] Optional/missing tools. Missing `psql` produced the documented explicit
  prerequisite error before setup could proceed. Explicit PATH-isolation checks confirmed missing Prex, watcher and Mailpit
  fail before service startup; unverified Prex versions fail closed.
  Two email profiles delivered synthetic `probe@forumkit.invalid` jobs through
  Mailer gRPC into separate Mailpit databases; each peer inbox count stayed
  unchanged. `probe@example.invalid` was rejected by the native sink.

The second worktree was then cleaned using its exact `delete-<id>` confirmation.
Its two databases, four roles and local state were removed. The first worktree's
inbox remained reachable with HTTP 200, its databases remained, and the shared
PostgreSQL process still served queries. The first worktree was stopped with
`down-all`; its synthetic data and logs remain for inspection.

The first cold Rust workspace build took 7m03s with one Cargo job. For the second
worktree, build outputs were copied with independent copy-on-write files before
recompiling path-dependent crates; no writable target directory was shared.
A measured successful warm `dev` invocation took 7.88 seconds wall time and its
command process tree reported maximum RSS 71,072 KiB. That RSS is for the startup
command, not the detached running stack. The retained target directory after
builds/checks/tests was about 1.5 GiB. These host measurements are observations,
not performance guarantees or a benchmark of simultaneous cold builds.

Reproduce against two explicitly prepared synthetic worktrees:

```sh
bun test tests/local-dev
bun tests/local-dev/acceptance.ts <root-a> <root-b>
# Run from root-a; stops/restarts root-a and temporarily edits/restores probe files:
bun tests/local-dev/lifecycle.ts <root-b> --synthetic-local-only
# Switch both worktrees to dev email first:
bun tests/local-dev/mail.ts <root-a> <root-b>
just check
```

The tests require the explicit local prerequisite PATH in each shell. Local
acceptance output, service logs and timings are ignored under `.local-dev/`.
The queue/object helpers remain standalone adapters, Solver remains unimplemented,
OIDC remains unconfigured, and observability remains optional. These are service
foundation limits, not claims of production readiness. No files outside the
FK-003B ownership list were changed, and the root Justfile integration remains a
separate change as requested.
