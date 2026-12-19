# Jobs: queues, worker artifacts, and failure handling

Status: queues, DLQs, worker roles, and gated Lambda wiring are implemented.
The Solver and Mailer Lambda adapters do not exist, so no function is created.
SES identities and production sending approval are external and absent; no
mail is sent.

## Queues

| Queue | Producer | Consumer | Visibility timeout |
| --- | --- | --- | --- |
| `forumkit-<env>-solver` | Core | Solver worker | 960 s (above the 900 s Lambda maximum) |
| `forumkit-<env>-mail` | Core | Mailer worker | 180 s |
| `forumkit-<env>-results` | workers | Core | 60 s |

Each has a DLQ (`-dlq`) with a redrive allow-policy that admits only its
source queue. Settings: KMS encryption with the environment key, TLS-only and
same-account queue policies, long polling (20 s), 64 KiB maximum message,
`maxReceiveCount` 5 (bounded 1-10), main retention 4 days (bounded to 4 days),
DLQ retention 3 days (bounded to 7). DLQ messages can still reference
sensitive jobs: reads need `kms:Decrypt`, which only workers and Core hold for
their own queues. Never log message bodies.

## Message and object contract

A message is a small JSON envelope:
`{schema, job_type, idempotency_key, input: {bucket, key, version_id}, created_at}`.
It carries no names, email addresses, credentials, or free text. Inputs and
outputs live in the job-data bucket:

| Prefix | Writer | Reader | Expiry |
| --- | --- | --- | --- |
| `solver/input/` | Core | Solver | 7 days |
| `solver/output/` | Solver | Core | 7 days |
| `mail/input/` | Core | Mailer | 7 days |
| `results/` | workers | Core | 7 days |

Noncurrent versions expire after 7 days. IAM grants each writer `PutObject`
only on its prefix and each reader `GetObject` only on its prefix. Mailer
recipient resolution and the SQS field list still need a privacy review
(FK-003 open decision).

## Idempotency and failure handling

- Keys are deterministic: `<job_type>/<idempotency_key>/<input version>`. A worker that sees an existing output object for the key returns success without redoing the work.
- Workers use `ReportBatchItemFailures` with batch size 1, so one failure never re-delivers other messages.
- After 5 receives a message moves to the DLQ. Redrive is manual and audited; there is no automatic DLQ replay.
- Core treats results as at-least-once and applies them with the idempotency key.

## Deployment gates for workers

A worker function exists only when `worker_artifacts.<name>` supplies a
versioned S3 object in the artifacts bucket, its base64 SHA-256, runtime,
handler, memory (128-3008 MB), timeout (at most 900 s), and concurrency
(2-10). The function then gets reserved concurrency and the event source
mapping gets `maximum_concurrency` at the same bound. Functions run outside
the VPC: they need S3 and SQS only, not the private database. Consumers are
enabled in `live`, and in `slim` only when `slim_jobs_enabled` is set; `dead`
removes functions and mappings. Scale-down disables consumers and waits until
no message is in flight before removing capacity.
