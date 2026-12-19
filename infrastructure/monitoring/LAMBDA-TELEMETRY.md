# Lambda telemetry bridge (proposal)

Status: **proposed**. Nothing here is implemented, deployed or measured. No Lambda function exists yet, no AWS resource was created, and no
code or Terraform file was changed. FK-003C does not edit `infrastructure/opentofu/**`, `scripts/cloud/**`, the root `Justfile` or any
service. Decisions below that need FK-003A or the integration agent are marked **needs A** or **needs integration**.

## 1. Facts this proposal starts from

| Fact | Source |
| --- | --- |
| Solver and Mailer Lambda adapters do not exist; no function is created. | A's `infrastructure/opentofu/docs/jobs.md` line 4 (branch `origin/feat/aws-opentofu-foundation`) |
| Worker functions run **outside the VPC** and need only S3 and SQS. | same file, "Deployment gates for workers" |
| The Collector has no public IP or listener; applications reach `collector.<env>.forumkit.internal` on 4317/4318 from **named application security groups only**. | A's `modules/o11y-runtime/main.tf` (ingress rules `otlp`, keyed by `application_security_group_ids`); `docs/architecture/aws-target.md` |
| Both Collector OTLP protocols require a bearer token; the host profile adds TLS 1.3. | `infrastructure/observability/config/collector/local.yaml`, `host.yaml` |
| A NAT gateway exists only in `live` (about 0.052 USD/h); an interface endpoint costs about 0.012 USD/h per endpoint per AZ. Both are A's dated figures, not re-verified here. | A's `docs/network.md` ("Live: private tasks with bounded egress") |
| Jobs are small JSON envelopes `{schema, job_type, idempotency_key, input, created_at}`; results go through the `results` queue to Core; delivery is at-least-once and Core applies results by idempotency key. The SQS field list "still needs a privacy review". | A's `jobs.md` ("Queues", "Message and object contract", "Idempotency") |
| Today Solver and Mailer are Rust gRPC servers, not Lambda handlers. They export traces only, through `crates/telemetry`. | `services/solver/src/main.rs:55-97`, `services/mailer/src/main.rs:105-141`, `crates/telemetry/src/lib.rs:17-38` |
| `docs/architecture/fk-003.md` line 129: applications never write directly to Prometheus, Loki or Tempo. | repo docs |

A has not published a Lambda security group or an `application_security_group_ids` entry for workers. FK-003C has not measured any Lambda
behaviour.

## 2. Requirements (from AGENTS.md, ADR 0008/0012, the FK-003C prompt)

1. No public OTLP endpoint, authenticated or not. No cross-environment telemetry path (dev Lambda never reaches prod Collector).
2. Telemetry must never fail, slow beyond a fixed bound, or retry a job.
3. No names, e-mail addresses, tokens, cookies, participant references, preferences, payloads or free-form text. Mailer's
   `SubmitEmailRequest` carries `recipient_address`, `subject` and `text_body` (`services/mailer/src/main.rs:43-48`); none of those may
   be copied into any span, log, metric or envelope field.
4. `dead` removes the functions and freezes the Collector host; the design must not depend on the host being up.

## 3. Options compared

| | A. VPC-attached Lambda → Collector (OTLP/HTTP, TLS + bearer) | B. CloudWatch Logs/EMF → private pull by the host | C. Lambda extension (OTel layer) | D. Job stats in the results envelope, observed by Core | E. Public or internet-reachable endpoint |
| --- | --- | --- | --- | --- | --- |
| New network path | ENIs in app subnets; SG rule Lambda SG → Collector SG 4318 (**needs A**) | Host → CloudWatch Logs API (`collector_https` egress exists on 443, but no endpoint or NAT is planned for the host) | Same as A, plus a local listener | none | public listener |
| Secret in the function | ingest token from Secrets Manager or an env var | none | token as in A | none | token |
| Extra AWS cost | Secrets Manager endpoint ≈ 0.024 USD/h for two AZs, or NAT (`live` only); possible SQS endpoint if the function calls SQS | CloudWatch Logs ingest/storage (outside the FK-003C retention and backup controls) | A's cost plus layer | none beyond existing SQS | rejected |
| Changes A's "outside the VPC" decision | **yes** | no | **yes** | no | n/a |
| Gives Lambda traces | yes | no | yes | no (Core can link a span via `traceparent`) | n/a |
| Gives job outcome and duration | yes | yes, if logs are parsed | yes | yes | n/a |
| Failure isolation | export on the job's critical path unless carefully bounded | decoupled | extension flush runs at shutdown | decoupled | n/a |
| Privacy surface | spans leave the function | a second telemetry store with its own retention | as A | one new envelope field set (needs the SQS field review) | n/a |
| Works while the host is frozen | exports fail, drop | logs accumulate in CloudWatch | exports fail, drop | Core only reports when running | n/a |

Honest notes on each option:

- **A** is the only one that gives real Lambda traces, but it reverses A's recorded decision that workers stay outside the VPC, adds
  a secret to every function, and needs either an endpoint or NAT that A deliberately keeps off while idle (`ADR 0006`).
- **B** keeps the function free of secrets and network, but it creates a second store of telemetry. CloudWatch retention, KMS and
  deletion would be separate from the controls in `COST-AND-RETENTION.md`. It also needs a Collector receiver for CloudWatch Logs and a
  host egress path; whether the pinned `otelcol-contrib` 0.166.0 image includes that receiver is **not checked** (confirm with
  `otelcol-contrib components` on the pinned digest before choosing B).
- **C** does not remove the network requirement; it only moves the exporter out of the function code. It adds cold-start weight.
- **E** violates the first requirement and is not considered further.

## 4. Recommendation for the dev canary: option D

Use **no direct Lambda export** in the dev canary. Each worker returns a tiny, fixed-shape outcome in the message it already sends
through the `results` queue, and **Core** (which the Collector already scrapes on `/metrics`) records metrics from it.

Why D first:

- No new network path, no secret in Lambda, no change to A's "outside the VPC" design, nothing to break when the Collector host is frozen.
- Failure isolation by construction: if the extra fields are missing or malformed, Core ignores them and applies the result as it does today.
- Everything stays inside the existing, reviewed flow: Lambda → SQS → Core → `/metrics` → Collector.

What D does **not** give (accepted for the canary):

- No spans from inside the Lambda. Core may start a span for result handling that carries an OTel **span link** to a `traceparent`
  the producer put in an SQS message attribute (optional, see section 6).
- No visibility when the function dies before it writes a result. That case is covered by queue age, depth and DLQ depth, which
  are already named as pending CloudWatch signals in `infrastructure/observability/pending/signals.yml`. Lambda platform metrics
  (`Duration`, `Errors`, `Throttles`) have no ingestion path into this stack yet; that remains deferred.

Deferred, revisit after the canary shows the need: option A for traces (needs A to decide VPC attachment, a Lambda security group,
and a token source), and option B for platform metrics (needs a receiver check and a retention decision).

### Proposed envelope additions (needs the SQS field-list privacy review)

| Field | Type | Rule |
| --- | --- | --- |
| `outcome` | enum `ok` / `error` / `timeout` / `rejected` | fixed set; never an error message |
| `duration_ms` | integer 0..900000 | worker-measured wall time of the handler body |
| `traceparent` | string, SQS message **attribute**, optional | produced by Core, copied through; random IDs only |

Nothing else. No job input, no object key, no `idempotency_key`, no `recipient_*`, no error text, no stack trace.

### Core-side metrics (names are proposals; **needs integration**)

| Metric | Labels | Bound |
| --- | --- | --- |
| `forumkit_job_results_total` | `queue` (`solver`, `mail`), `status` (`ok`, `error`, `timeout`, `rejected`) | 8 series |
| `forumkit_job_duration_seconds` (histogram) | `queue` | 2 × 14 series |

`queue` and `status` are already in the Collector allow-list (`config/collector/common.yaml`, `allowed_keys`), so **no Collector
change is needed**. The histogram observes once per idempotency key (Core already dedupes at-least-once deliveries), or counts would
inflate on redelivery.

## 5. Allow-list for any Lambda-originated telemetry

If option A or B is ever adopted, the attribute allow-list is the Collector's, unchanged (`redaction/allowlist` in `common.yaml`).
Allowed keys that make sense for a worker: `service.name` (`forumkit-solver-worker`, `forumkit-mailer-worker`), `service.version`,
`deployment.environment.name`, `rpc.system`, `error.type`, `queue`, `status`, `event`, `level`.

Rules, stricter than the Collector so the redaction never has to rescue the sender:

- No `job_id`, `idempotency_key`, object key, queue message ID, `recipient*`, `subject`, `template_id`, or any value taken from the job
  input. The Collector also masks any UUID-shaped value (`blocked_values`), and drops keys matching
  `participant|attendee|student|user|account|member|person|preference|affiliation|email|token|...`. Do not rely on that.
- Metric label values come from closed enums defined in the worker code. Trace and log attributes are the same closed set.
- Log/exception text is never exported: the Collector deletes `exception.message`, `exception.stacktrace` and masks suspicious log
  bodies, but the worker must not emit them either.
- Opaque correlation IDs are allowed only as the trace/span ID (random, carry no meaning). A job reference is not a metric label or span attribute.

## 6. Failure behaviour (all options except D, and Core's side of D)

- Export is fire-and-forget with a fixed budget: connect + send ≤ 1 s, **no retry**, drop on any error, never `await` it before the
  handler returns the result. A telemetry error is swallowed after incrementing one in-process counter.
- If the token or endpoint is missing or the secret fetch fails, telemetry is disabled for that invocation. The job proceeds.
- Never log the token, the Authorization header or a response body.
- For D: Core ignores an unknown or out-of-range `outcome`/`duration_ms`, counts `forumkit_job_results_total{status="rejected"}`
  only for fields that fail validation, and never rejects the result itself.
- Lambda's own `REPORT` line (`Duration`, `Init Duration`) is the source for cold-start cost; it is not measured yet.

## 7. Auth and rotation (applies to A/B/C only)

- Token source: the same secret the Collector reads (`/run/secrets/o11y-ingest-token`, per `local.yaml`/`host.yaml`), referenced by ARN
  through the SSM interface (`ingest_token_secret_arn` in `CONTRACT.md`). The function role gets `secretsmanager:GetSecretValue` on that one
  ARN only, plus `kms:Decrypt` for its key. Do not put the token in an environment variable (readable through
  `GetFunctionConfiguration`) or in the artifact.
- Rotation: the Collector's `bearertokenauth` extension reads the file; whether it re-reads on change without a restart is **not
  verified** here. Rotation is therefore a planned, operator-run change, not automatic, until tested.
- Use a **separate token per source class** if the Collector is later given multiple tokens; the single-token setup in this repo cannot
  revoke Lambda without revoking Core.
- ECS tasks have the same gap today: A's `modules/application/main.tf:42` injects only `OTEL_EXPORTER_OTLP_ENDPOINT`, and the interface-parameters validator accepts only
  `http://collector.<zone>:4318`, while the host profile requires TLS 1.3 and a bearer token. See `INSTRUMENTATION.md` section 2.

## 8. Test plan (synthetic only; no AWS)

1. **Envelope unit tests** (integration agent): validate `outcome`/`duration_ms`; reject extra keys; golden fixture with synthetic IDs only;
   assert no field name matches the Collector's `blocked_key_patterns`.
2. **Core handler test** (integration agent): feed a result with and without the new fields, redelivered twice with the same
   idempotency key; the histogram count increases once; invalid fields increment `status="rejected"` and the result is still applied.
3. **Local stack** (`just o11y dev up`, authorized local target only): run Core with a synthetic result injected; query
   `forumkit_job_results_total` and `histogram_quantile(0.95, sum by (le,queue) (rate(forumkit_job_duration_seconds_bucket[5m])))` in
   Prometheus; confirm labels are only `queue`, `status`, `job`, `instance`, `service`.
4. **Privacy probe**: send a result whose input references contain a generated e-mail-shaped and a UUID-shaped marker; confirm neither
   appears in `/metrics`, Loki or Tempo (same technique as the drill's `privacy:unsafe-attributes-stripped` step, see
   `scripts/o11y/src/drill.ts` lines 121-139 and `evidence/drill-evidence.json` `privacy_leaked_markers: []`).
5. **Option A/B only, if chosen later**: a dev-account canary with a synthetic payload, a deliberately wrong token (expect 401, job
   unaffected), a blocked Collector (expect export dropped within the 1 s budget, job unaffected), and `Init Duration` compared with and
   without the exporter.

## 9. Checklist for later owners (not done here)

**Agent A (OpenTofu)**
- [ ] Decide whether workers stay outside the VPC. Option D requires no change.
- [ ] For option A only: Lambda security group, `application_security_group_ids` entry, endpoint or NAT decision and its cost, Secrets Manager read grant.
- [ ] Resolve the existing mismatch: the application interface value is `http://collector.<zone>:4318` and no auth header is wired, but the host profile needs TLS 1.3 plus a bearer token.
- [ ] Add the SQS message-attribute allowance for `traceparent` if section 6's link is wanted.

**Integration agent**
- [ ] Add the three envelope fields to the worker-result contract after the privacy review; keep `proto/` as the only authored Protobuf source if the contract is a proto.
- [ ] Core: record `forumkit_job_results_total` and `forumkit_job_duration_seconds` (see `INSTRUMENTATION.md`, Core).
- [ ] Worker code: measure `duration_ms`, return a closed-enum outcome, never include error text.
- [ ] Run the tests in section 8.

**Privacy review (maintainers / data controller)**
- [ ] Approve the envelope field list and, if option A or B is ever adopted, retention for Lambda telemetry.

## 10. Open questions

- Which language will the Solver/Mailer Lambda adapters use, and does that SDK offer a no-retry, bounded-timeout OTLP/HTTP exporter with a private-CA trust option?
- Does the team accept losing in-function spans for the canary, or is option A worth reversing the VPC decision?
- Will Core be the only consumer of the `results` queue (as `jobs.md` says), so its metrics are the single source for job outcomes?
