# FK-003D: infrastructure integration (A + B + C)

Status: **proposed**. This page records how the FK-003A, FK-003B and FK-003C branches fit together on
`integration/fk-003d`. It does not mean anything was deployed. No AWS account, credential or paid resource was used.
The product MVP (PR #6 and FK-MVP-002) is a separate track: nothing here depends on its schema, and its migration
is not a prerequisite.

## What was integrated

| Track | PR | Head merged | Owns |
| --- | --- | --- | --- |
| FK-003B native development | #3 | `847922e` | `scripts/local-dev/**`, `justfiles/local.just`, `tests/local-dev/**`, `docs/operations/local-development.md` |
| FK-003A AWS lifecycle and OpenTofu | #5 | `3861059` | `infrastructure/opentofu/**`, `scripts/cloud/**`, `justfiles/cloud.just` |
| FK-003C observability runtime and recovery | #4 | `6bd2780` | `infrastructure/observability/**`, `infrastructure/monitoring/**`, `scripts/o11y/**`, `justfiles/o11y.just` |

The three branches change disjoint files, so they merged without conflicts. FK-003D owns the root `Justfile`, CI,
the cross-component test in `tests/lifecycle/`, the telemetry canary, and this page. It made small, listed changes
inside the other boundaries where the contracts required them ([Changes inside A/B/C boundaries](#changes-inside-abc-boundaries)).

## Public entry points

| Purpose | Command | Notes |
| --- | --- | --- |
| Native development (default) | `just local-setup`, `just dev [web\|core\|identity\|email\|solver]`, `just dev-list`, `just dev-logs`, `just dev-down`, `just dev-clean delete-<id>`, `just dev-down-all` | FK-003B. Per-worktree, no containers. |
| Compose development (previous default) | `just dev-compose`, `just dev-compose-email`, `just dev-compose-observe`, `just down`, `just logs` | Renamed from `dev`, `dev-email`, `dev-observe` as FK-003B proposed. `just integration` and `just migrate` are unchanged. |
| Optional local observability | `just o11y dev up\|down\|status\|backup\|freeze\|restore\|recover`, `just o11y validate\|test\|drill\|crash-drill\|tls-check\|s3-test` | FK-003C, mounted as a module. Never part of `just dev`. |
| Trace export opt-in | `just dev-telemetry on\|off\|status`, `just dev-telemetry-canary` | FK-003D. See [Telemetry canary](#telemetry-canary). |
| Cloud lifecycle | `just cloud-check` (offline), `just cloud-status`, `just cloud`, `just cloud-destroy`, `just cloud-recover`, `just cloud-bootstrap`, `just cloud-approve` | FK-003A. Everything except `cloud-check` needs AWS credentials and explicit authorization; see [first AWS test](../operations/aws-dev-first-test.md). |
| Offline lifecycle tests | `just test-lifecycle` (also run by `just test`) | Native runner, cloud controller, observability, and the cross-component freeze test. |

CI runs the same suites in the `Lifecycle contracts and offline OpenTofu` job, plus `offline-check.ts` with OpenTofu
1.11.5. The job has no AWS credentials or OIDC permission.

## Lifecycle contract: `forumkit-lifecycle/v1`

The single contract is FK-003A's
[`infrastructure/opentofu/docs/lifecycle-contract.md`](../../infrastructure/opentofu/docs/lifecycle-contract.md)
at `3861059`. It includes FK-003C's controller output format. FK-003C's
[`CONTRACT.md`](../../infrastructure/monitoring/CONTRACT.md) remains the source for host placement, storage and
restore requirements, and defers to v1 for the lock, exit codes and controller verbs.

- **Lock ownership and fencing.** One lock, `locks/<env>.json`, owned by Cloud. Every write is conditional, and the generation only increases. A held lock is never taken over by lease expiry. `fence` needs the named prior execution, an operator attestation, a reason, a heartbeat older than the lease and the 3,600 s credential lifetime, and no OpenTofu `.tflock`.
- **Nested freeze.** Cloud passes its owner handle to `scripts/o11y/controller freeze`. The controller checks the handle before every phase and never acquires, fences or releases the lock.
- **Exit codes.** 0 ok, 1 unexpected, 2 usage, 3 precondition, 4 lock, 5 integrity, 6 approval, 7 recovery required, 9 timeout. Cloud rejects as a contract violation any output whose kind does not match its exit code.
- **Manifest.** `forumkit-observability-backup/v1` under `forumkit-o11y/<env>/manifests/`, sealed with a canonical-JSON SHA-256. Cloud adopts one for a `dead` transition only if it passes the four checks in the contract.

### What FK-003D verified

| Check | Result |
| --- | --- |
| FK-003C's adapter, unchanged, against FK-003A's real lock CLI | fails closed (`cloud_lock_unavailable`), as FK-003A reported: syntax mismatch |
| FK-003C's adapter with FK-003A's v1 patch, against FK-003A's **real** `operation-lock` code over a directory store | 24 of 24 `contract.test.ts` cases pass. The stand-in fixture was removed; the test now always runs A's code (`scripts/o11y/test/fixtures/real-operation-lock.ts`). |
| `tests/lifecycle/freeze-blocks-teardown.test.ts`: A's real `runTransition` → A's real freeze arguments, local transport and result parser → C's real controller → C's nested lock → A's real lock CLI | freeze refused (exit 3) → `o11y-rejected`, rolled back to `slim`, no `app-runtime` dead apply, no `o11y-runtime` apply, ingress restored, lock released |
| Same, but the controller cannot prove the Cloud handle (exit 4) | `fenced`. No teardown and no further controller side effect (one `assert`, no heartbeat). `cloud-recover` with an attested fence rolls back and reopens intake. See finding 1. |
| FK-003A's own transition tests (fake controller) | freeze failure → rollback; exit 7 → lock kept, no rollback |

### Findings that need a decision

1. **A host-reported `fenced` leaves intake closed.** After C's controller exits 4, Cloud stops as if it had lost the lock, although it still holds it. Teardown never happens, but ingress stays off and the lock stays held until an operator runs `cloud-recover`. Option: on exit 4 from a nested freeze, Cloud re-asserts its own handle; if it still owns the lock, it treats the reply as `o11y-failed` and rolls back automatically. That is FK-003A's change.
2. **A nested freeze in AWS cannot verify the parent handle yet.** C's `CloudOperationLock.assertOwned` also sends `heartbeat`, which writes the lock. The host role may read `locks/<env>.json` but not write it, and the host has no `scripts/cloud`. Today a nested freeze in AWS therefore fails closed, so a `dead` transition with a running observability host would stop and roll back. The contract already says what to build: a read-only verifier that compares `state`, `operation_id`, `execution_id` and `fencing_generation` from S3. That is FK-003C's change. It does not affect the first AWS test, because observability stays off there.
3. **Gitleaks history finding.** The CI history scan fails on every PR because of one synthetic string in FK-003C commit `0460220` (`scripts/o11y/test/adapters.test.ts:172`, `AKIA…ABCDEFGHIJKLMNOP`, used to test redaction). The commit is pushed, and rewriting it would need a force-push. This branch adds a single fingerprint to `.gitleaksignore`. **Jack must approve** that allowlist entry, or choose another remedy.
4. **Unsigned commits on PR #3.** `fddf513` and `a9889e8` show no signature (`%G?` = `N`). The FK-003B merge commit in this branch is signed. If `main` requires signed commits, PR #3 needs a decision: a signed squash merge, or re-signing, which needs a force-push.

## Changes inside A/B/C boundaries

| File | Change | Why |
| --- | --- | --- |
| `scripts/o11y/src/state.ts` | FK-003A's `patches/fk-003c-cloud-lock-adapter-v1.diff`, applied unchanged | v1 CLI syntax and envelope |
| `scripts/o11y/test/contract.test.ts`, `fixtures/real-operation-lock.ts` (new), `fixtures/fake-operation-lock.ts` (removed) | lock cases run FK-003A's real CLI code; 60 s per-test timeout | the stand-in could diverge from A |
| `justfiles/cloud.just`, `justfiles/local.just` | removed `set shell`, `set dotenv-load` and `set working-directory`; headers updated | `just` forbids redefined settings in imports, and an imported `working-directory` would move every root recipe |
| `justfiles/o11y.just` | `root := source_directory() / ".."` | under `mod`, `justfile_directory()` is the repository root, so C's path pointed outside the repository |
| `scripts/local-dev/service.ts`, `scripts/local-dev/telemetry.ts` (new) | Rust services read the OTLP endpoint and token only from an explicit per-worktree marker | FK-003B required explicit integration instead of inherited OTel settings |

## Telemetry canary

`just dev-telemetry-canary` sends one real `GetServiceInfo` call from the BFF SDK to native Core with a random W3C
trace ID. It passes only when Tempo returns Core's `grpc.server` span for that trace ID, after the span went
through the authenticated local Collector. Preconditions are explicit: `just o11y dev up`,
`just dev-telemetry on`, then `just dev core`. The marker stores the loopback endpoint and the token's path, never
the token. Endpoints other than `http://127.0.0.1:<port>` are refused. Results are in the PR description.

Not covered: Core's `/metrics` scrape from the container network (`targets/core.yml`), Identity and Web spans
(no exporter), and logs to Loki (no log exporter). These are the instrumentation gaps listed in
[`INSTRUMENTATION.md`](../../infrastructure/monitoring/INSTRUMENTATION.md).

## Recommended merge order (needs Jack)

1. Approve the Gitleaks allowlist entry, then merge it to `main` first, alone or as part of this PR. Until then every PR stays red.
2. **#3 (FK-003B)**: independent of A and C.
3. **#5 (FK-003A)**: independent of B. The contract document is the v1 reference.
4. **#4 (FK-003C)**: the v1 adapter patch and the real-CLI fixture from this branch should land with it, or in this PR. Without them, C's adapter fails closed against A.
5. **This PR**, rebased onto `main` after 2–4. It then contains only the root `Justfile`, CI, `tests/lifecycle`, the canary, docs, and the listed boundary edits.

Alternative: merge this PR alone, after all three are approved, as the single integration merge. Either way,
nothing merges without Jack's approval and green required checks.
