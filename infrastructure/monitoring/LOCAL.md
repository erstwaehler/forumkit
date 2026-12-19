# Local observability stack (optional)

Not part of `just dev`; never started implicitly. Data lives in `infrastructure/observability/.data/<env>` (git-ignored) with a local filesystem
object store standing in for S3. No AWS access, credentials or participant data are involved; use only synthetic telemetry.

## Prerequisites
- Bun (version pinned by `package.json`), `tar`, and **Docker Compose v2 or Podman with a compose provider** (rootless Podman verified; the overlay
  `compose.podman.yml` is selected automatically). Force an engine with `O11Y_ENGINE=docker|podman`.
- Internet access once, to pull the six pinned images (about 1.5 GB). Images are multi-arch.
- Host capacity: the stack is limited to about 3.9 GiB of RAM (Collector 512 MiB, Prometheus 1 GiB, Loki 768 MiB, Tempo 1 GiB, Grafana 512 MiB,
  Alertmanager 128 MiB; override with `O11Y_MEM_*`) and a few hundred MiB of disk for a drill; Prometheus is capped at 8 GB, retention 30 d. Run single
  components with compose profiles (`collector`, `prometheus`, `loki`, `tempo`, `grafana`, `alertmanager`) if memory is tight.

## Use
```sh
just --justfile justfiles/o11y.just dev up        # creates data dir, generates ingest token + Grafana password (git-ignored), starts the stack
just --justfile justfiles/o11y.just dev status
just --justfile justfiles/o11y.just dev backup    # verified backup; brief ingestion gap
just --justfile justfiles/o11y.just dev down      # stops runtime, keeps data
just --justfile justfiles/o11y.just validate      # config/rule/dashboard validation with the pinned images
just --justfile justfiles/o11y.just test          # unit tests (no containers)
just --justfile justfiles/o11y.just drill         # full backup/restore drill with synthetic data (~8 min, needs containers)
just --justfile justfiles/o11y.just crash-drill   # SIGKILL a real freeze/backup mid-operation, then resume/recover (~12 min, needs containers)
just --justfile justfiles/o11y.just tls-check      # TLS 1.3 / mTLS / bearer-token ingestion test of the pinned Collector (ports 34317/34318/34133)
just --justfile justfiles/o11y.just s3-test        # S3 adapter + staged restore against a LOCAL S3-compatible service (moto, loopback; ~13 min; first run needs PyPI once)
```
(`just o11y dev up` once the root Justfile imports `mod o11y 'justfiles/o11y.just'`.) Endpoints, loopback only: OTLP/HTTP `127.0.0.1:24318`, OTLP/gRPC `:24317`,
Grafana `:23000` (user `forumkit-admin`), Prometheus `:29090`, Loki `:23100`, Tempo `:23200`, Alertmanager `:29093`. Ports and limits are overridable through
`O11Y_PORT_*` / `O11Y_MEM_*` (see `compose/compose.yml`).

Producers must send `Authorization: Bearer <token>` (see `.data/dev/secrets/ingest-token`); see [CONTRACT.md](CONTRACT.md) for the runner settings.
