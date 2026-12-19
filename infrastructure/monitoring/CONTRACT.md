# Integration contract (FK-003C → FK-003A and FK-003B)

Status: **proposed interface**; the lock and controller sections follow FK-003A's published contract and are implemented and tested on the FK-003C side against a stand-in for A's CLI (not yet against A's real code). No AWS resource, role, parameter or secret named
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

### The single agreed contract: one lock, one controller entry point

Status: **FK-003C implements A's published contract** (`infrastructure/opentofu/docs/interfaces.md` on `feat/aws-opentofu-foundation`, commit
`ff5caab`). An earlier FK-003C proposal for a different lock CLI is withdrawn. There is exactly one environment lock and exactly one
fencing counter: A's `locks/<env>.json` in the bootstrap bucket. FK-003C has no cloud lock of its own, and the local file lock is
used only when `O11Y_LOCK_COMMAND` is unset (development and tests; never prod).

**Verified against A's real code (FK-003D).** The agreed version is `forumkit-lifecycle/v1`
(`infrastructure/opentofu/docs/lifecycle-contract.md`), which supersedes the `interfaces.md` syntax above. `CloudOperationLock` now uses the v1
syntax and envelope (FK-003A's `patches/fk-003c-cloud-lock-adapter-v1.diff`). The stand-in fixture was removed: `contract.test.ts` drives
A's real `operation-lock` command code over a directory store (`scripts/o11y/test/fixtures/real-operation-lock.ts` →
`scripts/cloud/src/testing/file-store-cli.ts`), and all 24 cases pass. `tests/lifecycle/freeze-blocks-teardown.test.ts` runs A's transition
against this controller. Still open: in AWS the host can read but not write `locks/<env>.json`, so a nested freeze needs a read-only parent
verifier instead of `assert` + `heartbeat` (see `docs/architecture/fk-003d-integration.md`).

#### Where infrastructure invokes this controller

| Who | Command | Runs where | Lock |
| --- | --- | --- | --- |
| A, `dead` transition preflight | `scripts/o11y/controller inspect --env <env> --json` | on the observability host (via SSM Run Command; **transport not implemented**) | none (read-only) |
| A, `dead` transition, host running | `scripts/o11y/controller freeze --env <env> --operation-id <cloud-op> --execution-id <exec> --fencing-generation <n> --json` | on the host | **nested**: verifies A's handle before every phase; never acquires, takes over or releases it |
| A, after freeze or before adopting | `scripts/o11y/controller verify-manifest --env <env> --manifest-id <id> --json` | on the host or anywhere with archive read access | none (read-only) |
| A or a scheduler, standalone backup | `bun scripts/o11y/src/cli.ts <env> backup --operation-id <id>` | on the host | acquires through `operation-lock acquire` (A's CLI), releases at the end |
| Host `start-guard.sh` | `environment-control get <env>` | on the host | none; FK-003C never writes the mode |

`scripts/o11y/controller` prints exactly one JSON document on stdout (A parses it directly) and one JSON error line on stderr. Output
shapes are A's `O11yObservation` / `O11yManifest` (`scripts/cloud/src/ports.ts`):

- `inspect` → `{host: absent|stopped|running, instanceId, volumeIds, dataVolumeState: empty|initialized|unknown, telemetryObjects,
  manifests: [{id, operationId, instanceId, volumeIds, complete, verified}], inProgressFreeze: {operationId, parentOperationId}|null,
  startedSinceLatestManifest}`. `verified` here means "sealed digest valid, environment matches, completion marker present"; it is **not**
  a re-download. `verify-manifest` is the full re-download and re-hash. An unreadable, foreign or unsealed manifest is reported with
  `complete=false, verified=false`.
- `freeze` → the manifest `{id, operationId, instanceId, volumeIds, complete: true, verified: true}` after the host is stopped and the
  runtime removed. `id` is the backup ID A passes to `verify-manifest`. It is idempotent per Cloud operation: the child operation is
  `freeze-<cloud-operation-id>`; a repeat call returns the same manifest without touching the host, an interrupted one is resumed, a
  rolled-back one starts attempt `.a2`, `.a3`, ….
- `verify-manifest` → `{verified: bool, reason}`; `false` for a wrong environment, incomplete, missing or checksum-mismatched manifest.

`instanceId` and `volumeIds` are **whatever the host environment reports** (`O11Y_INSTANCE_ID`, `O11Y_VOLUME_IDS`, set from IMDS by the
launch asset). They are not discovered or trusted blindly: A must keep cross-checking against EC2 (its read-only fallback already
does) before adopting a stopped host. Empty in local development.

#### Lock and fencing (verified behaviour)

1. **Ownership is asserted before every journaled phase** (`runPhase` guard), not just at start and end. A fenced execution stops
   before its next side effect: no further service stops, no restart, no manifest, no lock release or rewrite, no journal write. Exit 4,
   `fenced`. Tested: the lock is taken over inside the `baseline` phase; the next phase never runs, the new owner's lock is untouched.
2. **Nested operations** (`Context.inheritedLock`, `NestedOwnerLock`): `acquire`, `takeover` and `release` throw `nested_lock_misuse`;
   only `assertOwned` works. A stale or forged handle is refused before any side effect. On failure the runtime is rolled back to
   running and the parent lock stays with the parent; the child journal records `outcome=rolled_back` and `parent`.
3. **Standalone operations** use A's `operation-lock`: `acquire --operation-id --owner forumkit-o11y:<exec>` (A generates the execution
   ID and generation; FK-003C uses the handle A returns), `assert` + `heartbeat` before each phase, `release` at the end. `recovery_required`
   (exit 7) keeps the lock held.
4. **Resume after a crash needs A's fence.** A `held` lock is never taken over by timeout. `takeover` first tries `acquire` (works for a
   `paused` or `released` lock of the same operation). Otherwise it needs the operator's explicit proof, which FK-003C never infers:
   `O11Y_FENCE_PRIOR_EXECUTION`, `O11Y_FENCE_CONFIRM_TERMINATED=true`, `O11Y_FENCE_REASON` (≥ 10 characters). Without them it fails
   `writer_not_fenced` (exit 4). With them it calls `operation-lock fence …`; A enforces lease age, credential expiry and the
   OpenTofu-lock check and writes its audit record. A refusal is `writer_not_fenced`. A fence that returns a lock for another operation is refused (`lock_held`).
5. If the lock command is unavailable or returns something unreadable, every operation fails closed (`cloud_lock_unavailable`, exit 4).

#### Exit codes and error mapping

Controller exit code is the lifecycle exit code. FK-003A's adapter currently turns every non-zero exit into `o11y-failed`; the table gives
the mapping FK-003C recommends A adopt (**not agreed; A's change**):

| Exit | `kind` / `error` (stderr JSON) | Meaning | Suggested A error |
| --- | --- | --- | --- |
| 0 | — | success | — |
| 1 | `unexpected` | unexpected failure | `o11y-failed` |
| 2 | `usage` | bad arguments | `usage` |
| 3 | `precondition` (`prod_execution_pending`, `wrong_environment`, `partial_runtime`, `stopped_state_untrusted`, …) | refused before any destructive step | `o11y-rejected`; **`prod_execution_pending` = controller unavailable, so keep A's read-only fallback** |
| 4 | `lock` (`fenced`, `lock_held`, `writer_not_fenced`, `cloud_lock_unavailable`, `nested_lock_misuse`) | not the owner / cannot prove ownership | `fenced` / `lock-held` / `stale-lock-unproven` |
| 5 | `integrity` (`asset_checksum`, `asset_unavailable`, `manifest_*`, `object_*`, `wrong_environment`, `probe_failed`) | verification failed; nothing destructive happened | `o11y-failed`; do not adopt or remove compute |
| 6 | `approval` | protected approval missing | `approval-required` |
| 7 | `recoveryRequired` | recovery failed; intake stays closed; lock stays held | `o11y-failed`; run recover, no other mutation |
| 9 | `timeout` | bounded wait expired | `o11y-failed` |

Rules A can rely on: `freeze` exits 0 only after a verified manifest exists and the runtime was removed; `backup` exits 0 only after services
are ready again; any non-zero exit leaves the previous deployment running or recoverable, never partially deleted, and never deletes the last
known-good backup.

**Production is plan-only in FK-003C.** `controller … --env prod` exits 3 `prod_execution_pending` with nothing on stdout. Because the file
`scripts/o11y/controller` now exists, A's current adapter will call it instead of its own read-only fallback, and will therefore see exit 3 on
`prod`. A must treat that code as "controller unavailable" (use `unavailableO11y(fallbackInspect)`), otherwise `dead` transitions would fail
differently than today. Both are fail-closed.

`bun scripts/o11y/src/cli.ts <dev|prod> <up|down|backup|freeze|restore|recover|status|cutover|retire> [flags]` is the operator CLI. Prod
requires explicit env + account + region + `--operation-id`; mutations require `--approval-ref`; **every prod command is plan-only**
(`--dry-run`), otherwise exit `3 prod_execution_pending` (or `6` without an approval reference) and no AWS call. Its final stdout line is JSON
`{ "ok": bool, "result" | "error": {kind, code, message} }`; logs go to stderr.

### Adoption of a completed freeze
`status` reports `frozen: {operation_id, backup_id}`. The manifest's `host.instance_id` and `host.volumes` are filled from `O11Y_INSTANCE_ID` /
`O11Y_VOLUME_IDS` when supplied. A's adoption rule (complete, verified, matches instance and volumes, not started since) maps to
`inspect.manifests[]` plus `startedSinceLatestManifest`, which is true when any service runs, no freeze is recorded, or a different backup is
the recorded freeze. Tested on the local runtime model; **not tested against EC2**, where the instance and volume IDs must come from the host.

### Restore and object stores in S3
Restore never writes into the live Loki/Tempo buckets. For S3-resident stores the manifest's object inventory pins, for each key, the exact
version (or an explicit delete marker) and its SHA-256, taken after every object-store writer stopped. Restore re-creates exactly that
cutoff-current state by version-pinned server-side copy into `<archive-prefix>/<env>/restore-stage/<restore-id>/<store>/` in the **archive**
bucket, then re-hashes every staged object. Refused: an inventory whose recorded source is not the configured bucket
(`object_source_mismatch`), a staging prefix inside the live store or that is not empty, a recorded version that no longer exists
(`object_version_unavailable`), and an unexpected extra object in the stage. The restore role therefore needs `s3:GetObjectVersion` and
`kms:Decrypt` on the live Loki/Tempo buckets and `s3:PutObject` + `kms:Encrypt` on the stage prefix only. The verification stack still
reads local storage: S3 object content is verified byte-for-byte, **not** by querying Loki/Tempo over the staged prefix.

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
1. A confirms the controller error mapping, the `prod_execution_pending` fallback and the SSM transport to the host (the lock CLI contract itself is A's and is adopted unchanged). 2. Image delivery to the host without public egress (A). 3. Lambda telemetry bridge (see handover). 4. Data-controller
approval of retention (30/14/93 days). 5. Whether production uses mTLS in addition to the bearer token.
