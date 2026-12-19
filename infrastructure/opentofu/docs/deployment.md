# Deployment procedure, image artifacts, and database initialization

Status: procedure defined and implemented in `scripts/cloud`. Not executed
against AWS. No `apply` or `destroy` was run in this milestone.

## Image artifact requirements

- Images are deployed by immutable digest only (`sha256:<64 hex>`). The application module rejects tags and mutable references, and running modes refuse to plan without digests for Web, Identity, Core, and (slim) Traefik.
- Default registry: ECR repositories `forumkit/<env>/<service>` with immutable tags, KMS encryption, scan on push, and a lifecycle policy (untagged after 14 days, at most 30 tagged images). Execution roles can pull only their own repository.
- Images must be `linux/arm64` (task definitions declare `ARM64`). CI already builds `linux/amd64,linux/arm64`; pushing to ECR with OIDC is an integration task.
- Traefik is pinned by digest. Its repository is supplied explicitly (for example an ECR pull-through or mirror). Docker Hub pulls from the slim host are possible but not recommended.
- GHCR alternative: only public images, referenced by digest, with no repository credentials. Private GHCR would need a static token in Secrets Manager, which this design avoids.
- Offline validation never requires images to exist; tests use synthetic digests.

Digests, secret ARNs, the public hostname, and the ACM certificate ARN live in
`environments/<env>/deployment.json`. All values are non-secret references, so
they are bound to the plan through the source commit.

## Runtime secret material

The services read some secrets as values and others as PEM file paths:

| Service | Values (ECS `secrets`) | Files under `/run/forumkit` |
| --- | --- | --- |
| Web | none | `core-ca.pem`, `client.pem`, `client-key.pem` (gRPC mTLS client) |
| Identity | `IDENTITY_DATABASE_URL` (secret JSON key `url`), `BETTER_AUTH_SECRET` | `rds-ca.pem` |
| Core | `CORE_DATABASE_URL` (secret JSON key `url`) | `client-ca.pem`, `server.pem`, `server-key.pem`, `rds-ca.pem` |

Each task has a non-essential `materialize-tls` init container from the same
image. It receives the PEM references as ECS secrets, writes the files to a
task-scoped volume with mode 0400 owned by uid 10001, and exits. The service
container mounts the volume read-only and starts only after the init
container succeeds. The init container runs as root only to change file
ownership. **Integration check:** confirm that each image provides `/bin/sh`
and `chown`, and that the volume mount works as written; otherwise add native
PEM-from-environment support to the services.

All secret values are created outside OpenTofu (Secrets Manager versions are
never managed in state; the policy check rejects
`aws_secretsmanager_secret_version`, `random_password`, `tls_private_key`, and
`SecureString` parameters).

## Database initialization

Cluster creation (`app-persistent`) and schema/role initialization are
separate. The cluster's master password is managed by RDS in Secrets Manager
and never read by OpenTofu. A one-time, approved initialization task:

1. Runs inside the VPC (an ECS one-off task, or SSM port forwarding from an administrator session) with the master secret.
2. Creates databases `forumkit_core` and `forumkit_identity` and roles `forumkit_core_migrator`, `forumkit_core_app`, `forumkit_identity_migrator`, and `forumkit_identity_app`, with the same grants as `infrastructure/compose/postgres/init/001-roles.sh`.
3. Generates role passwords inside that task and writes them only as `{"url": "postgres://...?sslmode=verify-full&sslrootcert=/run/forumkit/rds-ca.pem"}` into the four `forumkit/<env>/database/*` secrets.
4. Runs Core and Identity migrations with the migrator URLs.

This task is not implemented here (it needs the role script parameterized for
Aurora and a reviewed one-off task definition). See the integration notes.

## Approved deployment procedure (later milestone)

1. Bootstrap the account ([bootstrap](bootstrap.md)) and record account IDs and the state key ARN.
2. `just cloud <env> dead`: creates `app-persistent`, `o11y-persistent`, and an empty `app-runtime` (cluster and namespace only). Each plan needs its own approval.
3. Provision secrets and run database initialization.
4. Push images, record digests and secret ARNs in `deployment.json`, and commit.
5. `just cloud <env> slim` (or `live`). The controller plans each stage, asks for approval of each digest, opens ingress only after services are healthy, and records every phase in the journal.
6. `just cloud-status <env>` to compare desired and observed state and list residual cost.
7. After the event: `just cloud <env> dead` or `just cloud-destroy <env>`.

Production runs inside the protected `production` GitHub environment with the
production apply role. An approver runs `just cloud-approve prod <operation> <digest> --ticket <change>`
from the `production-approval` environment, and the controller resumes with
`--resume <operation>`. Approving a digest never approves a different plan: a
stale or substituted plan file changes the binding and requires a new approval.
