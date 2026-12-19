# Observability host assets (FK-003C)

Status: **templates, never executed**. Nothing here has run on an EC2 instance. FK-003A renders and owns the launch path; FK-003C
owns these files. See `infrastructure/monitoring/CONTRACT.md` for the interface and `HANDOVER.md` for open items.

| File | Purpose |
| --- | --- |
| `user-data.sh.tpl` | Launch asset. Formats the data volume only when it has no filesystem, fetches the pinned release artifact (SHA-256 checked), writes non-secret settings from SSM, and writes secrets from Secrets Manager into a tmpfs that is never archived. |
| `forumkit-o11y.service` | systemd unit. No `ExecStop`: stopping is always done by the lifecycle controller so a flush and drain happen first. |
| `start-guard.sh` | Refuses to start while the desired mode (`environment-control get <env>`) is `dead` or unreadable. |
| `iam/` | Instance-role policy template and the S3/KMS/secret requirements. |

## Host layout (`/var/lib/forumkit-o11y`, one encrypted persistent EBS volume)

| Path | Content |
| --- | --- |
| `data/{prometheus,loki,tempo,collector,grafana,alertmanager}` | Component state, including write-ahead logs and the Collector's persistent queue. Archived by `backup`/`freeze`. |
| `objects/` | Local-mode object store only. Unused when Loki/Tempo use their S3 buckets. |
| `targets/core.yml` | Prometheus-style file service-discovery list the Collector scrapes (`- targets: ["<core-private-ip>:7070"]`). **Empty by default (no scrape).** It is operator- or integration-written; nothing in FK-003C writes it. Core's private `/metrics` is the only observability → application path A allows. |
| `state/` | Controller journal (phase records, fencing generations seen). Not telemetry. |

Secrets live in `/run/forumkit-o11y/secrets` (tmpfs) and are **never archived**; the backup manifest records only where a recovery
secret comes from, not its value.

## Where infrastructure invokes the controller

The cloud lifecycle controller (FK-003A, `scripts/cloud`) calls `scripts/o11y/controller` (installed on the host as `forumkit-o11y-controller`) with three commands; the controller runs
**on this host**, so the call has to travel there (SSM Run Command is the intended transport). See `CONTRACT.md` for the exact flags,
JSON shapes, exit codes and the lock/fencing rules.

| Caller | Command | When |
| --- | --- | --- |
| `scripts/cloud` mode transition to `dead` | `controller inspect --env <env> --json` | preflight, before application intake closes |
| `scripts/cloud` mode transition to `dead` | `controller freeze --env <env> --operation-id … --execution-id … --fencing-generation … --json` | host running: nested freeze under the Cloud-owned lock |
| `scripts/cloud` after freeze or before adoption | `controller verify-manifest --env <env> --manifest-id <id> --json` | prove the archive before removing compute |
| Scheduled backup (later) | `forumkit-o11y <env> backup --operation-id …` | standalone; takes the Cloud lock itself through `operation-lock acquire` |

## Open items for this host (not done)

1. ~~Bun is not installed~~ **Resolved:** the release artifact (`scripts/o11y/release.sh`) carries compiled executables; `user-data.sh.tpl` verifies
   `SHA256SUMS` and installs `forumkit-o11y` and `forumkit-o11y-controller`. Verified to run with no Bun on `PATH`; arm64 build exists but was not executed.
2. **No transport from A's controller to the host** is implemented. A's adapter currently executes `scripts/o11y/controller` on its own machine.
3. `O11Y_INSTANCE_ID` / `O11Y_VOLUME_IDS` are now written to `host.env` by the template (IMDS instance ID; the data volume ID from the NVMe serial of the data device). Untested on EC2: a device whose serial is not `vol…` makes the template fail closed.
4. Secrets are fetched once at boot. Rotation without a restart works only with directory mounts and rename-into-place; both are now the layout (measured: token 0 s, certificate 61 s). Nothing triggers rotation yet; that is A's secret-distribution decision.
5. Image delivery without public egress (ECR mirror or approved path) is undecided.
