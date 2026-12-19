# Integration contract (FK-003C → FK-003A and FK-003B)

Status: **proposed interface**, implemented on the FK-003C side only as far as stated. No AWS resource, role, parameter or secret named
here exists yet. FK-003C does not edit `infrastructure/opentofu/**`, `scripts/cloud/**`, the root `Justfile` or any service.

## For FK-003A (OpenTofu / cloud lifecycle)

### Placement and network
- One dedicated EC2 host in `eu-central-1`, **different AZ from the primary application host**, no public IP, no public listener, no inbound SSH.
  Administration through SSM Session Manager or a separately reviewed VPN. Images are multi-arch (amd64 + arm64 verified), so Graviton is possible.
- Security-group rules (and nothing else):

  | From | To | Port | Purpose |
  | --- | --- | --- | --- |
  | Named application SGs (Web, Core, Identity) | Collector SG | tcp/4317, tcp/4318 | OTLP ingestion (TLS 1.3 + bearer token) |
  | Collector SG | Core SG | tcp/7070 | scrape `/metrics` only (Core's HTTP listener also serves `/livez`, `/readyz`: do not add other observability→app rules) |
  | none | Grafana/Prometheus/Loki/Tempo/Alertmanager ports | — | loopback only on the host; reached via SSM port forwarding |

  The application subnets must not reach any data-store port. Egress needs the S3 gateway endpoint plus KMS, SSM, SSM Messages, EC2 Messages and
  Secrets Manager (interface endpoints or an approved path). Pulling container images at boot needs either a mirror in ECR with its endpoints or an
  approved egress path: **undecided; open item for A**.
- Sizing is a proposal until measured: the `compose.host.yml` memory limits sum to ≈6 GiB (Collector 768 MiB, Prometheus 2 GiB, Loki 1 GiB, Tempo
  1.5 GiB, Grafana 512 MiB, Alertmanager 128 MiB), so start at 8 GiB RAM. Data volume: encrypted gp3, start 100 GiB (Prometheus is capped at 8 GB).

### Assets A consumes
| Path | Use |
| --- | --- |
| `infrastructure/observability/versions.env` | pinned image tags **and OCI index digests** (single source of truth) |
| `infrastructure/observability/compose/compose.yml` + `compose.host.yml` (+ `compose.host-mtls.yml`) | stack definition; host overlay pins digests, binds only the Collector to the private IP |
| `infrastructure/observability/config/**` | Collector, Prometheus + rules, Loki, Tempo, Alertmanager, Grafana provisioning + dashboards |
| `infrastructure/observability/host/user-data.sh.tpl` | launch template (placeholders: `__SSM_PREFIX__`, `__DATA_DEVICE__`, `__RELEASE_ARTIFACT_URI__`, `__RELEASE_SHA256__`); contains no secrets |
| `infrastructure/observability/host/forumkit-o11y.service`, `start-guard.sh` | systemd unit; start refused while desired mode is `dead` or unreadable |
| `infrastructure/observability/host/iam/` | instance-role policy template + S3/KMS/secret requirements |
| `scripts/o11y/**` | lifecycle CLI (Bun). Release artifact = a tarball of `infrastructure/observability` + `scripts/o11y`, addressed by SHA-256 |

### Non-secret SSM parameters the host reads (`/forumkit/<env>/interfaces/o11y/<name>`, Standard tier)
`environment`, `loki_bucket`, `loki_kms_key_arn`, `tempo_bucket`, `tempo_kms_key_arn`, `control_bucket`, plus **secret ARNs only** (never values):
`ingest_token_secret_arn`, `grafana_admin_secret_arn`, `ingest_tls_cert_secret_arn`, `ingest_tls_key_secret_arn`.
Archive settings used by the CLI come from explicit environment variables (`O11Y_ACCOUNT_ID`, `O11Y_REGION=eu-central-1`, `O11Y_ARCHIVE_BUCKET`,
`O11Y_ARCHIVE_PREFIX` default `forumkit-o11y`, `O11Y_KMS_KEY_ARN`) plus `--operation-id`; the archive keys are
`<prefix>/<env>/manifests/<backup-id>.json`, `.../assets/<operation-id>/<role>.tar.gz-<sha256>`, `.../objects/<sha256>`.

### Outputs A should publish for applications
`collector_private_dns` and `collector_endpoint` (`https://<private-dns>:4318`) under the same SSM prefix. FK-003B/applications use only that URL.

### Storage requirements
Loki and Tempo buckets (separate per environment/account): versioning on, SSE-KMS, public access blocked, TLS-only policy, **no lifecycle expiration**
(compactors enforce 30 d / 14 d; only the locked retention controller deletes versions). The archive bucket is versioned, SSE-KMS, write-once from
the host (no delete permission); only the retention controller role may delete versions under the shared lock. See `host/iam/README.md`.

### Lifecycle invocation and exit codes
Invoke `bun scripts/o11y/src/cli.ts <dev|prod> <up|down|backup|freeze|restore|recover|status|cutover|retire> [flags]` on the host (via SSM Run Command).
Prod requires explicit env + account + region + `--operation-id`; mutations require `--approval-ref`. **In FK-003C every prod command is plan-only**
(`--dry-run`); without it the CLI exits `3 prod_execution_pending` (or `6` without an approval reference) and performs no AWS call. The final line on
stdout is JSON `{ "ok": bool, "result" | "error": {kind, code, message} }`; logs go to stderr.

| Exit | Meaning | Controller action |
| --- | --- | --- |
| 0 | success (or dry-run plan printed) | continue |
| 1 | unexpected failure | treat as failed phase; run `recover` |
| 2 | usage / bad arguments | fix invocation |
| 3 | precondition refused before any destructive step (wrong env/region/account, state exists, mixed state, freeze in progress) | do not proceed; inspect `error.code` |
| 4 | lock held or this execution was fenced | stop; another controller owns the lock |
| 5 | integrity/compatibility verification failed (checksum, manifest, versions, probes) | nothing destructive happened; do not cut over or remove compute |
| 6 | protected approval missing | obtain approval |
| 7 | `recovery_required`: recovery failed, intake stays closed, lock stays held | run `recover`; do not start another mutation |
| 9 | bounded wait timed out (readiness, drain, stop) | treat as failed phase |

Rules the controller can rely on: `freeze` exits 0 only after a verified manifest exists and the runtime was removed; `backup` exits 0 only after services
are ready again; any non-zero exit leaves the previous deployment running or recoverable, never partially deleted, and never deletes the last known-good backup.

### Lock and fencing (what FK-003C needs from A)
The CLI is written against a lock port (`OperationLock`: `read|acquire|takeover|assertOwned|release`) with a local-file implementation used in dev/tests.
For prod it expects `scripts/cloud/operation-lock acquire|fence|assert|release|read --env <env> --json` returning `{fencing_generation}`. That command
contract is **my proposal; A has not confirmed it**. Until it exists the cloud adapter fails closed. Nested freeze (Cloud-owned lock) requires passing the
parent operation ID and fencing generation; FK-003C implements the inheritance in the library (`Context.inheritedLock`) but no CLI flag exposes it yet.
`environment-control get` is called by `start-guard.sh` (read the desired-mode object); FK-003C never writes the mode.

### Adoption of a completed freeze
`status` reports `frozen: {operation_id, backup_id}`. The manifest's `host.instance_id` and `host.volumes` fields exist but are **empty in FK-003C**
(no EC2 host); Cloud must fill them from the instance on the host side before it can verify "still stopped, same volumes". Not implemented/tested.

## For FK-003B (native local runner)

The local stack is optional and never part of `just dev`: `just o11y dev up` / `down`. Services bind loopback only.

| Setting | Value |
| --- | --- |
| OTLP/HTTP endpoint | `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:24318` (Core's crate appends `/v1/traces`; give the base URL) |
| Auth header | `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer <contents of infrastructure/observability/.data/dev/secrets/ingest-token>` — a locally generated, git-ignored token; no header ⇒ HTTP 401 |
| Scrape Core `/metrics` | write `infrastructure/observability/.data/dev/targets/core.yml`: `- targets: ["host.containers.internal:<core-http-port>"]` (use `host.docker.internal` with Docker); empty list = no scrape |
| Grafana | `http://127.0.0.1:23000`, user `forumkit-admin`, password in `.data/dev/secrets/grafana-admin-password` |

Services must keep starting when this endpoint is down (exporters are best-effort). Do not put names, e-mail addresses, tokens, participant references or
free-form values in span/metric attributes: the Collector strips them, but the contract is to not send them. Whether Core's OTLP exporter can present client
certificates (needed only for the optional mTLS overlay) is **unverified**.

## Open items needing a decision
1. Lock/fence CLI contract (A). 2. Image delivery to the host without public egress (A). 3. Lambda telemetry bridge (see handover). 4. Data-controller
approval of retention (30/14/93 days). 5. Whether production uses mTLS in addition to the bearer token.
