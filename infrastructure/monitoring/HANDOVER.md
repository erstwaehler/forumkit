# FK-003C handover: self-hosted observability runtime and recovery

Status: implemented and verified **locally** (rootless Podman, amd64, a local S3-compatible service, synthetic data only). Nothing was provisioned in or sent to AWS.
**Not production-ready**: production needs approved real infrastructure, a real restore drill and data-controller approval of retention.
Draft PR only; not merged, not deployed. Production commands remain plan-only.

This file has three parts: milestone 3 (limits triage and fixes, newest), milestone 2 (dev-cloud-integration blockers) and milestone 1 (the original runtime, still accurate).

## Milestone 3: multipart upload and the "limits" from milestone 2

Each limit was classified before work started. High and medium items were fixed or measured; low items and items that cannot be tested on this host are listed with the reason.

| Limit (milestone 2) | Importance | Outcome |
| --- | --- | --- |
| Single `put-object` caps at 5 GiB | **high** | **Multipart upload with a conditional complete** (`If-None-Match: *` on `CompleteMultipartUpload`). Threshold and parts 64 MiB, at most 10,000 parts, 4 in flight, each part SHA-256-verified by S3; failure aborts the upload. |
| S3-resident object inventory downloads and hashes every version | medium | **Fixed**: S3 versions are immutable, so a hash verified for an exact (key, version) in the previous published backup is reused; only new versions are read. `inspect` no longer hashes anything to count objects. |
| Manifest "latest version" trust | medium | **Fixed**: a manifest key with more than one version is refused (`manifest_versions`, exit 5) by restore and reported unverified by `inspect`. A forgery that also deletes the original is still caught only by `--expect-sha256`. |
| Bun not installed on the host | medium | **Fixed**: `release.sh` builds a reproducible tarball with compiled `o11y` and `o11y-controller` (x64 and arm64) and a `SHA256SUMS`; the template installs them. Verified to run with no Bun on `PATH`. |
| Secret rotation untested | medium | **Measured, found a defect, fixed**: a token replaced by rename under a single-file mount was never seen, and the certificate was never reloaded. Now directory mounts plus `reload_interval: 1m`; measured token 0 s, certificate 61 s, no restart. |
| Core's exporter cannot do TLS (suspected) | medium | **Measured: confirmed** (no TLS backend in the resolved dependency graph). Not fixable in my paths: one `Cargo.toml` feature for the integration agent. |
| Host identity empty in manifests | medium | **Fixed in the template** (instance ID from IMDS, volume ID from the NVMe serial). Untested on EC2. |
| IAM template lacked version reads | medium | **Fixed** (`s3:GetObjectVersion`, `s3:ListBucketVersions` on the live buckets, no delete). |
| Staged S3 objects verified by bytes, not by query | low | Not done. The manifest pins each object's SHA-256 and every staged object is re-hashed; querying Loki/Tempo over the staged prefix would add proof of usability but needs Loki/Tempo reading S3 inside the verification stack. |
| `inspect.verified` is shallow | low | By design; `verify-manifest` is the full re-download and A calls both. Documented in `CONTRACT.md`. |
| `copy-object` caps at 5 GiB per object when staging | low | Loki chunks and Tempo blocks are far smaller; a larger object fails closed (`object_version_unavailable`). |
| Docker, arm64 runtime, Tempo 3.1.2, EC2/EBS/KMS, Core with client certs, A's real lock CLI | not testable here | Docker is not installed; no arm64 emulator (cannot be installed without root); Tempo 3.1.2 is an upgrade decision; the rest need AWS or code I do not own. |

### Bugs found while implementing and measuring
1. **`Bun.write(path, Bun.file(src).slice(a, b))` ignores the slice in Bun 1.4.4 and writes the whole file** (measured: three ranges all produced 12,583,035 bytes). Used for multipart parts it would have silently corrupted every large archive. Replaced by a streaming range copy (`copyByteRange`) with a content-level regression test.
2. `S3ArchiveStore.putFile` read the entire archive into memory only to learn its size (and the local store did the same). Both now use the file size.
3. Secrets layout: see the rotation row above. A single-file bind mount cannot see a rename.
4. Drills shared fixed ports with a developer's dev stack: the crash drill failed to start while another dev stack was running. Added `O11Y_PORT_OFFSET` (validated, default 0); `just o11y drill` and `crash-drill` use 1000.

### Measured results (this milestone)

| Command | Result |
| --- | --- |
| `bun test scripts/o11y/test` | **98 pass, 0 fail**, 580 assertions (16 S3 integration tests skipped without a local endpoint) |
| `just o11y s3-test` (moto, loopback, real `aws` CLI) | **16 pass, 0 fail**: everything from milestone 2 plus a real 3-part object (ETag `-3`), replace refused at completion (412) with one version kept and no incomplete upload, mid-upload failure aborts, backup and restore with every object multipart, hash reuse (second backup hashed 2, reused 1), manifest with a second version refused, re-sealed forgery refused only with the pinned digest |
| `scripts/o11y/validate.sh` | **14/14** against the pinned images, including the new host-overlay check (directory mounts, no stale single-file mount, exactly two listeners on the private address) |
| `just o11y rotation-check` | **all expectations held**: token in place 0 s; token by rename under a file mount **never**; under a directory mount 0 s; certificate without `reload_interval` **never**; with it 2 s; **production config as shipped: certificate 61 s, token 0 s** |
| `just o11y tls-check` (production layout) | 42/42 |
| `scripts/o11y/release.sh --arch both` | x64 and arm64 tarballs; `SHA256SUMS` verifies; x64 build is bit-for-bit reproducible (two builds, identical SHA-256); the arm64 executable is `ELF aarch64` and was **not run**; run with `PATH=/usr/bin:/bin` (no Bun) the compiled `o11y dev status` printed status JSON and the controller returned exit 3 for `prod` |
| `just o11y crash-drill` (offset ports) | **21/21 again** after this milestone's changes (regression check on real containers, port offset 1000 so it ran beside another developer's dev stack): resume 2.7 s, resumed manifest restored (probes replayed), telemetry served after `up`, kill + `recover` 4.4 s with intake reopened, normal backup afterwards |
| `bun run lint`, `tsc --noEmit` on `scripts/tsconfig.json` | clean |

### Still open (unchanged owners)
A: run the contract cases against the real `operation-lock`; map controller exit 3 `prod_execution_pending` to "unavailable"; SSM transport; secret distribution that rotates by rename; bucket lifecycle `AbortIncompleteMultipartUpload` (1 day, no version expiry). Integration: enable a rustls feature for Core's OTLP exporter; write the scrape target file; BFF spans; gRPC status metric.

---

## Milestone 2: blockers to a dev-only cloud integration

| Blocker | Result | Evidence |
| --- | --- | --- |
| One agreed lock/fencing/manifest/exit contract with FK-003A | **Done on the FK-003C side**, against A's *published* contract. The FK-003C lock proposal is withdrawn. Tested through a stand-in for A's CLI, **not yet against A's real code**. | `CONTRACT.md` (single contract, where infrastructure invokes the controller), `scripts/o11y/test/contract.test.ts` |
| Verified lock ownership before every side effect | **Fixed a real gap**: the journal previously asserted ownership only at start and end. Now before every phase; a fenced execution does nothing further (no stop, restart, manifest, release or journal write). | `contract.test.ts` "per-phase fencing" |
| Staged restore through the S3 adapter | **Done and tested against a local S3-compatible service** (moto): backup, restore, version-pinned object staging into a new prefix, wrong environment, tamper, deletion, interruption. Not run against AWS. | `scripts/o11y/test/s3.integration.test.ts`, `just s3-test` |
| Crash/resume on the real local runtime | **Done; found and fixed a real bug.** See below. | `evidence/crash-resume-evidence.json`, `just crash-drill` |
| ARM64 availability | **Manifests verified for all six pinned digests; runtime not run** (no arm64 emulation on this host). | table below |
| TLS/mTLS ingestion tests | **42/42 passed** on the pinned Collector. | `evidence/tls-ingestion-evidence.json`, `just tls-check` |
| Private/authenticated Lambda telemetry | **Proposal written, nothing built.** Recommends no direct Lambda export for the canary. | `LAMBDA-TELEMETRY.md` |
| Minimum service instrumentation, measured vs pending | **Written; Core still not run against the stack.** | `INSTRUMENTATION.md` |

### Exact measured results (this milestone)

| Command | Result |
| --- | --- |
| `bun test scripts/o11y/test` | **83 pass, 0 fail**, 523 assertions (55 original + 24 contract/fencing/controller + 4 crash-resume). The 11 S3 integration tests are skipped without a local endpoint. |
| `just s3-test` (moto 5.2.7, loopback, real `aws` CLI) | **11 pass, 0 fail** (284 s wall, tests run concurrently). Covers backup through S3 with a write-once manifest and restore into a separate tree; wrong environment (precondition, exit 3); a newer attacker-written version of an asset key does not affect the pinned restore; tampered manifest refused, and a re-sealed forgery refused when the approved digest is pinned; deleted pinned asset version fails closed (exit 5) with live state untouched; restore interrupted by an S3 failure leaves live state untouched and is retryable; backup interrupted mid-upload publishes no manifest and a later backup succeeds; writes disabled and wrong-account refusal; S3-resident object stores: cutoff-current versions staged into a new prefix (a-v2, c-v1 present, deleted b absent, post-cutoff changes absent) with no write to the live buckets; foreign source, missing stage, overlapping/non-empty stage prefix and a vanished pinned version all refused. |
| `just crash-drill` (real containers, real SIGKILL) | **21/21 checks passed.** Kill window hit `archive=in_progress`; lock left held; competing `backup` and `up` refused (exit 4); `--resume` exit 0 in 2 s; one manifest; the resumed manifest restored into an isolated stack (20 checks, 8 probes); 3 traces served after `up` from the frozen data. Second scenario: kill during `tempo_drain` with intake closed, `recover` exit 0 in 6.9 s, intake reopened (new trace accepted and queried), no manifest from the crashed backup, journal `aborted`, lock released, normal backup afterwards exit 0. |
| `just tls-check` | **42/42 passed.** TLS 1.3 only; TLS 1.2 refused; token 200/401/401/400; gRPC status 0/16; mTLS: no cert or foreign-CA cert refused, valid cert + token 200, valid cert + no token 401; only 4317/4318/13133 published on loopback; six unsafe attributes did not leak. Startup to healthy about 1.1 s. |
| ARM64 | `linux/arm64` is present in the OCI index of **all six** pinned digests (Collector 0.166.0, Prometheus v3.16.0, Loki 3.7.11, Tempo 3.1.1, Grafana 13.3.2, Alertmanager v0.35.0). `podman run --platform linux/arm64` fails with `Exec format error`: no qemu binfmt here, so **no arm64 container was run**. |
| `bun run lint`, `bun run typecheck` (root) | clean (Biome: 74 files, no fixes; typecheck 5/5 tasks; `scripts/tsconfig.json` checked directly with `tsc --noEmit`) |

S3 integration measurements: one backup is **55 `aws` CLI calls and 116 s** here (about 2 s per CLI invocation); one restore is **15 calls and 32 s**. The suite runs its tests concurrently (11 tests, 12 cores) because serially it took 35 minutes. This latency is inherent to shelling out to the CLI; it is acceptable for backups but is a reason to prefer an SDK client later.

### Bug found by the real crash drill (not by any fake-based test)

After a crash during archiving the stack is fully and cleanly stopped and the journal proves it, but `clean_stop` is only written at the end of an operation. `capture` therefore refused to resume with `stopped_state_untrusted`: **resume was unusable in the one case it exists for.** Fix: on `--resume`, the operation's own journal (`services_stopped` done and every service recorded stopped) counts as the clean-stop proof. It stays safe because resume re-runs the inventory phase and fails closed with `source_changed` if any stopped-state file differs from the digest recorded right after the clean stop (tested: a writer that touches the data between crash and resume is refused, no manifest, stack restored). Covered by `scripts/o11y/test/resume.test.ts`.

### Other bugs found by running against real S3 semantics
- `AWS_PROFILE=''` aborts the aws CLI. The local-S3 wiring now *unsets* profile/role/web-identity variables (`Exec.unsetEnv`) and sets only dummy static credentials, an empty config and a loopback endpoint. A non-loopback endpoint is refused (`s3_endpoint_not_loopback`).
- A failed download could leave a plausible partial file: `S3ArchiveStore.getToFile` now writes to a sibling path and renames.
- A missing or unreadable archive object during restore is now an integrity failure (`asset_unavailable`, exit 5), not "unexpected" (exit 1).

### What FK-003A and the integration agent still must do (not done here)

| Owner | Item |
| --- | --- |
| **A** | Run `contract.test.ts` "cloud lock adapter" and "per-phase fencing" cases against **`scripts/cloud/operation-lock`** (stand-in used so far). |
| **A** | Treat controller exit 3 `prod_execution_pending` as "controller unavailable" and keep the read-only fallback; the file `scripts/o11y/controller` now exists, so A's adapter will call it. Adopt (or amend) the exit-code mapping in `CONTRACT.md`. |
| **A** | Transport to the host: the controller runs on the host, A's adapter currently runs it locally. SSM Run Command is intended; nothing implements it. |
| **A** | Pass `O11Y_INSTANCE_ID` / `O11Y_VOLUME_IDS` (from EC2) so manifests carry the identity A compares; keep cross-checking against EC2. |
| **A** | Collector transport mismatch: ECS tasks get only `OTEL_EXPORTER_OTLP_ENDPOINT` (`http://…:4318`); the host profile needs TLS 1.3 plus a bearer token. |
| **A / host** | ~~Bun not installed~~ resolved by the compiled release artifact (milestone 3). Image delivery without public egress is undecided. |
| Integration | Root `Justfile`: `mod o11y 'justfiles/o11y.just'`. CI: `bun test scripts/o11y/test`; optionally `scripts/o11y/validate.sh`. Not added here. |
| Integration | Run Core against `just o11y dev up`; confirm scraped metric names (`INSTRUMENTATION.md` section 6); add `forumkit_rpc_requests_total{service,method,grpc_code}` and span status; the BFF has no spans. |
| Integration | Core's OTLP exporter has **no TLS backend** (measured with `cargo tree`): an `https://` Collector is unreachable until a rustls feature is enabled. |
| Integration | Write the Core scrape target file on the host (`targets/core.yml`); nothing does. |
| Integration | Adapters for Solver/Mailer results (Lambda proposal option D) after the SQS field privacy review. |
| Maintainers | Approve retention (30/14/93 days; 7/4/3) and the SQS envelope field list. |

### New gaps and limits found this milestone
- ~~`put-object` limit~~ **Resolved in milestone 3** (multipart with a conditional complete).
- ~~S3 object-store backup cost~~ **Resolved in milestone 3** for unchanged versions (hashes reused); a first backup of a large store still reads every version once.
- **Staged S3 objects are verified byte-for-byte, not by query.** The verification stack still reads local storage, so Loki/Tempo are not queried over the staged prefix.
- `inspect` reports `verified` as "sealed, environment matches, completion marker"; the full re-download is `verify-manifest`. A should always call both before adopting.
- ~~Manifest-latest-version trust~~ **Resolved in milestone 3**: a second manifest version is refused; the approved digest pin still covers an attacker who deletes the original.
- Not tested: Docker, arm64 at runtime, certificate rotation, Core's exporter with client certificates, Tempo 3.1.2, EC2/EBS/KMS behaviour, SSM transport.

---

## Milestone 1 (unchanged): what was built

| Area | Files |
| --- | --- |
| Pinned stack (Collector 0.166.0, Prometheus 3.16.0, Loki 3.7.11, Tempo 3.1.1, Grafana 13.3.2, Alertmanager 0.35.0, index digests) | `infrastructure/observability/versions.env`, `SOURCES.md` |
| Local stack with per-component profiles, loopback ports, bounded memory | `infrastructure/observability/compose/compose.yml`, `compose.podman.yml` |
| Production host assets (digest-pinned overlay, optional mTLS overlay, systemd unit with desired-mode start guard, user-data template, IAM template) | `compose/compose.host.yml`, `compose.host-mtls.yml`, `host/**` (now with `host/README.md`) |
| Configuration (auth/TLS ingestion, allow-list redaction, persistent queues, S3-or-filesystem Loki/Tempo, limits, provisioning) | `infrastructure/observability/config/**` |
| Alert rules (35) with promtool tests; dormant templates for uninstrumented signals | `config/prometheus/rules/`, `tests/rules/*.test.yml`, `pending/` |
| Dashboards (app overview, observability health, coverage/gaps) | `config/grafana/dashboards/`, `tests/rules/check-dashboards.sh`, `METRICS.md` |
| Lifecycle CLI (Bun + Effect): up, down, backup, freeze, restore, cutover, recover, status, retire; controller entry point | `scripts/o11y/src/**`, `scripts/o11y/controller`, `justfiles/o11y.just` |
| Tests, drills | `scripts/o11y/test/**`, `scripts/o11y/{validate,tls-check,s3-local-test}.sh`, `src/{drill,crash-drill}.ts` |
| Docs | `infrastructure/monitoring/{README,LOCAL,RUNBOOK,CONTRACT,COST-AND-RETENTION,ALERT-ROUTING,LAMBDA-TELEMETRY,INSTRUMENTATION,HANDOVER}.md` |
| Evidence | `infrastructure/monitoring/evidence/{backup-manifest.sample,drill-evidence,crash-resume-evidence,tls-ingestion-evidence}.json` |

Only `infrastructure/monitoring/**`, `infrastructure/observability/**`, `scripts/o11y/**` and `justfiles/o11y.just` were changed. No OpenTofu, `scripts/cloud`, root `Justfile`, service, `.gitignore` or `docs/` edit.

### Backup/restore drill, milestone 1 (local filesystem archive, real containers, ~13 min)
- Ingestion boundary: no token → 401, wrong token → 401, malformed → 400; generated e-mail/participant/body/authorization attributes reached Tempo with zero leaked markers.
- `backup` 121.6 s (35 s Tempo drain, flush, 7 asset archives, re-download/re-hash, manifest read-back, restart); telemetry gap upper bound 75 s.
- `restore` into separate storage and an isolated stack: 78.3 s, 23 checks (asset SHA-256, WAL-aware inventories, object staging, `promtool tsdb list`, Grafana `integrity_check`, readiness, 11 baseline probes). A silently corrupted object was refused (`asset_checksum`).
- `freeze` 76.5 s, `up` after freeze 43.4 s, `down` 76.3 s. Peak memory of both stacks about 2.2 GB.
- These are local numbers on tiny data; they do not establish production RPO/RTO. Single host: recoverable, not highly available.

### Findings from milestone 1 that changed the design
1. Collector `prometheusremotewrite` has no persistent queue → metrics use Prometheus' native OTLP receiver.
2. Tempo logs `context canceled` for an in-flight block completion at SIGTERM (the block stays in the WAL): drain waits for the completion queue, counts deferrals in the manifest, still aborts on other errors.
3. Loki loads only the first `-config.file`: one file with environment expansion.
4. Redaction must not match `service.name`.
5. Grafana 13 needs ~1.5 min on first start; `promtool tsdb list` needs a writable mount.

### Remaining gaps from milestone 1
No node exporter (EBS/CPU need native AWS alarms); one shared ingestion token; instrumentation gaps (only Core's `forumkit_rpc_request_duration_seconds` exists); cost items keep billing while frozen (`COST-AND-RETENTION.md`); retention needs data-controller approval.

## Next milestones
1. A runs the contract tests against its real lock CLI; agree the exit-code mapping and the host transport.
2. Implement multipart upload and a scalable S3 object inventory.
3. Integration agent: run Core against the stack, add gRPC status/DB/queue instrumentation, fix the Collector transport wiring.
4. After A provisions a **development** account: one real backup + restore drill on EC2/EBS/S3 (RPO/RTO, TLS/mTLS, Graviton), then adopt-a-freeze with Cloud.
5. Retention approval and alert-routing review; quarterly and pre-event drills; only then consider production.
