# First AWS Development test: smallest slice and preflight

Status: **proposed, not executed.** No AWS account, credential, plan or resource was used to write this. Running any
step needs explicit, step-specific authorization from Jack. Production is out of scope. Prices come from FK-003A's
dated [cost model](../../infrastructure/opentofu/docs/cost-model.md) (USD, `eu-central-1`, read 2026-12-19). They are
estimates, not quotes.

## The smallest deployable slice

There are two stages. Only stage 1 can be deployed today.

| Stage | What exists afterwards | Ready? | Recurring cost |
| --- | --- | --- | --- |
| **1. Bootstrap + `dead` baseline** | State bucket and key, plan/apply roles, audit logging; Aurora (paused), buckets, keys, secret containers, private zone, observability volume. No EC2, NAT, ALB or public IPv4. No application. | Infrastructure code is ready and tested offline. Follow FK-003A's [first Development apply](../../infrastructure/opentofu/docs/first-dev-apply.md). | ≈ USD 13.60 per month (bootstrap ≈ 1.00 + `dead` ≈ 12.60), plus Aurora wake time |
| **2. One time-bounded `slim` window** | One Graviton host (Spot) running Web, Core and Identity behind Traefik, reached by a synthetic test operator only. Observability stays off (`o11y_in_slim=false`), so `dead` records a no-data skip. | **Blocked** by the [application dependencies](#unmet-application-dependencies) below. | ≈ USD 0.12 per hour while running, on top of `dead` |

Stage 2 is the first test that runs ForumKit code in AWS. Bound it like this:

- **Time:** one window of at most 4 hours, with a named start and end time. At the end, run `just cloud dev dead` and confirm `just cloud-status dev` shows desired `dead`, observed `dead`, no EC2, NAT, ALB or public IPv4. A window left running for a month would cost ≈ USD 85 plus `dead`.
- **Cost cap:** an AWS Budgets alert at USD 25 per month on the Development account, created by the account owner before stage 1 (FK-003A requirement 4). The expected cost of stage 2 is under USD 1 (4 h × 0.12, plus egress cents). A budget alert notifies; it does not stop resources. The hard bound is the end-of-window `dead` transition, and someone must be named to run it.
- **Data:** synthetic only. No participant, school or real e-mail data, no import, no SES. Mail stays disabled (Mailer is Mailpit-only, and workers stay at zero).
- **Approvals:** every mutating step prints a plan digest. Jack approves each digest explicitly (bootstrap, `dead` baseline, `slim`, return to `dead`). There is no auto-approve.

## Required inputs for stage 2

| Input | Where it goes | Source today |
| --- | --- | --- |
| `linux/arm64` image digests for Web, Identity, Core and Traefik, pushed to the Development ECR | `images` variable of `app-runtime` | CI builds amd64+arm64 images but never pushes them. No reviewed push workflow exists. |
| Database roles and schemas in Aurora (Core and Identity app/migrator roles, separate databases, least-privilege grants) | one-off initialization task | `infrastructure/compose/postgres/init/001-roles.sh` is Compose-only. No Aurora init task exists. |
| Core and Identity migrations | migration task per service | `forumkit-core migrate` and Identity's `migrate` exist. They are not packaged as ECS tasks. |
| Identity secret (`BETTER_AUTH_SECRET`) and the database connection secrets | Secrets Manager containers from `app-persistent`, values written out of band | No reviewed secret-writing procedure exists. Values must never enter OpenTofu state. |
| Public hostname with a DNS record pointing at the `slim` host, for Traefik's ACME TLS challenge | `public_hostname` | Not decided. The host's public IPv4 changes on each `slim` start unless an Elastic IP is added (≈ USD 3.65 per month). |
| Database CA bundle parameter | `database_ca_bundle_parameter_arn` | Not created. Services must use `sslmode=verify-full`. |

## `dead`, archival and residual cost

`dead` is the normal idle mode. It removes runtime and keeps every persistent resource, so the environment can
return to `slim` or `live` in minutes. It is **not free**. Development retains ≈ USD 14.50 per month in year 1:

| Retained in `dead` | USD per month (Development) |
| --- | --- |
| KMS keys: state, application, observability (rotation adds 1.00 per key from year 2) | 3.00 |
| Secrets Manager containers (~14) | 5.60 |
| Route 53 private zone | 0.50 |
| Aurora storage (1 GB) | 0.12 |
| Aurora compute while paused (maintenance wakes, unmeasured) | 0 to ~2 |
| Observability data volume (30 GB gp3) | 2.86 |
| Stopped observability host root volume (only after it has existed) | 1.90 |
| ECR images (5 GB) | 0.50 |
| S3 state, logs, archives, snapshots | cents at assumed sizes |

`just cloud-status dev` lists every billable resource it can observe. `just cloud-destroy dev` removes **runtime
only**: it never deletes Aurora, buckets, keys, secrets, backups or state.

**Archival is a different mode and is not implemented.** FK-003A's option D would replace the Aurora cluster with
a verified snapshot and remove the observability volume after a verified freeze. It cuts idle cost to
≈ USD 9.70, but restoring takes tens of minutes and re-running database initialization. It requires a successful
restore drill, two approvals and a break-glass role, because the apply role cannot delete `Lifecycle=persistent`
resources. Nothing in this integration changes that rule. The cheaper reversible options (A: host `absent` in `dead`;
B: no observability storage until first use; ≈ USD 7.90 combined) are also proposals. Teardown of persistent
Development resources stays a manual administrator procedure (see FK-003A's
[teardown](../../infrastructure/opentofu/docs/first-dev-apply.md#teardown)).

## Unmet application dependencies

These block stage 2 independently of the infrastructure. They are application work, not infrastructure gaps.

| Dependency | Status | Blocks |
| --- | --- | --- |
| Reviewed workflow that pushes arm64 images to ECR by digest | missing | `slim` |
| Aurora database initialization task (roles, databases, grants) | missing | `slim` |
| Migrations packaged as one-off tasks | missing | `slim` |
| Out-of-band secret-writing procedure | missing | `slim` |
| Public hostname and DNS ownership decision | missing | `slim` TLS |
| `materialize-tls` init container verified with each image, or PEM-from-environment support | not verified | `slim` with database TLS |
| `core.svc.<env>.forumkit.internal` SAN in Core's certificate | missing | Web → Core TLS |
| Idle pool timeouts in Core (`sqlx`) and Identity (`pg`) so Aurora can pause | missing | cost only: without them Aurora stays at ≥ 0.5 ACU while `slim` runs |
| Public Identity callback design and review | not done (`identity_public_callback=false`) | external sign-in only |
| Solver and Mailer Lambda adapters; SES transport with external approval | missing | jobs and mail (stay disabled) |
| Core OTLP exporter with TLS (`reqwest-rustls`) and the ingest token; Bun exporters | missing | observability in AWS |
| FK-003C read-only parent-lock verifier on the host; Bun and the controller on the host | missing | freezing a running observability host in AWS |

## Dev-only preflight checklist

Run this before every Development AWS step. It never applies to Production. Stop at the first failure.

**Repository and offline gates (no credentials)**

- [ ] On a reviewed, clean commit of `main` (the controller refuses a dirty tree and binds the commit into every plan digest).
- [ ] `just cloud-check` exits 0 (fmt, validate, mocked plans for every module and root).
- [ ] `just test-lifecycle` exits 0, including `tests/lifecycle/freeze-blocks-teardown.test.ts`.
- [ ] CI is green on that commit, including the Gitleaks history scan.

**Account and identity**

- [ ] `infrastructure/opentofu/accounts.json` names the Development account ID, and it differs from Production's.
- [ ] The AWS CLI profile is an IAM Identity Center session for the Development account only. No root user, IAM user keys or long-lived credentials.
- [ ] `aws sts get-caller-identity` prints the Development account ID and a `forumkit-dev-*` or approved administrator role.
- [ ] `AWS_REGION=eu-central-1`. No other region.
- [ ] The controller uses `/usr/bin/tofu` (or `FORUMKIT_TOFU`), not a shell wrapper that injects other credentials.

**Cost and time**

- [ ] The AWS Budgets alert (USD 25 per month) exists, with a recipient who will act on it.
- [ ] For a `slim` window: start and end time written down, and one named person responsible for `just cloud dev dead` at the end.
- [ ] `just cloud-status dev` shows the expected starting mode and no unexpected billable resources.

**Data and safety**

- [ ] Only synthetic data. No participant, school or real e-mail data anywhere in the account, logs or screenshots.
- [ ] Mail stays off (no SES), and jobs stay at zero.
- [ ] Observability stays off for the first window (`o11y_in_slim=false`), so `dead` does not need a nested freeze.
- [ ] No lock is held: `just cloud-status dev` shows `released` or no lock. Never fence without the attested procedure in the lifecycle contract.

**Approval**

- [ ] Jack has authorized this specific step (bootstrap, `dead`, `slim` window, or return to `dead`) in writing.
- [ ] Every printed plan was reviewed with `tofu show` before its digest was approved. Check for: no public database or gRPC port, no IAM user or access key, no secret versions in state, deletion protection on Aurora, and the four required tags.

**After the step**

- [ ] `just cloud-status dev` matches the target mode. The lock is `released`.
- [ ] The next day: Cost Explorer by service matches the cost table.
