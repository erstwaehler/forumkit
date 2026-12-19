# Observability cost, capacity and retention

Status: proposal. There is no dollar estimate: the workload, instance size, retention approval and traffic are unknown, and FK-003 requires an AWS
Pricing Calculator run with dated inputs. This page lists what accrues and what controls it.

## Retention (starting values, **require data-controller approval before production**)

| Data | Where | Active retention | Enforced by |
| --- | --- | --- | --- |
| Metrics | Prometheus TSDB on encrypted EBS | 30 d **and** 8 GB cap (whichever hits first drops oldest blocks) | `--storage.tsdb.retention.time/size` |
| Logs | Loki (S3 in prod) | 30 d (720 h) | Loki compactor (`limits_config.retention_period`) |
| Traces | Tempo (S3 in prod) | 14 d (336 h) | `backend_worker.compaction.block_retention` (confirmed in Tempo's effective config) |
| Verified backups | archive bucket | 7 daily + 4 weekly + 3 rolling monthly; nominal expiry 93 d | locked retention controller (`retire`) |
| Config / dashboards | Git + each manifest | history | Git |

S3 lifecycle expiry stays **off** for Loki/Tempo data buckets: versions referenced by a live manifest must survive compaction deletes. The retention
controller (`just o11y <env> retire --apply`) is the only thing that removes versions, only under the shared mutation lock, never the newest verified
manifest, and keeps assets still referenced by a retained manifest. Expiry is an eligibility time, not a deadline: if a scheduled replacement fails the
older checkpoint is kept (and its extra storage cost reported). Do not extend retention silently.

## Limits that bound ingestion and storage

Collector: memory limit 384 MiB (spike 96), 4 MiB request cap, per-exporter queue 2000 and 120 s retry window; Prometheus: scrape sample/label limits, 8 GB
TSDB cap; Loki: 4 MB/s ingest (8 MB burst), 2000 streams, 15 labels, 64 KiB line cap; Tempo: 5 MB/s ingest (10 MB burst), 1 MB per trace, 20 000 traces.
Label sets are bounded to `service`, `method`, `job`, `instance`, `le` and a short allow-list (see [METRICS.md](../observability/METRICS.md)).

## What costs money

| Item | Driver | Control |
| --- | --- | --- |
| EC2 host (single, separate AZ) | instance-hours while running | `freeze`/`down` stop it; **no HA** |
| EBS data volume (encrypted gp3) | GB-month **even when frozen** | size cap; snapshot lifecycle owned by A |
| EBS snapshots | stored GB (incremental) | keep only what the backup policy needs |
| S3 Loki/Tempo buckets | storage + requests; **versions referenced by live manifests persist** after active retention | retention controller; no lifecycle expiry |
| S3 archive bucket | 7+4+3 archives per environment; each contains TSDB, WALs, Grafana DB | compressed tar.gz; verify before keeping |
| KMS | per-key monthly + requests (SSE-KMS bucket keys reduce requests) | bucket keys on |
| Cross-AZ data transfer | OTLP from app AZs to the observability AZ (both directions of response are small) and Collector → Core scrape | the AZ separation is a deliberate resilience trade-off; measure before optimizing |
| VPC endpoints | hourly per endpoint per AZ if interface endpoints (SSM/KMS/Secrets) are used | share with the app account design (A) |
| Secrets Manager | per secret per month (4 secrets) | — |

## Residual charges when frozen

Frozen (`freeze`) or `dead`: **no EC2 compute**, but EBS volume and snapshots, S3 buckets (Loki/Tempo data + archive + retained versions), KMS keys and
Secrets Manager secrets keep billing. `status` prints this list for the environment. The local stack has no cloud cost; it uses local disk
(`infrastructure/observability/.data`, git-ignored).

## Capacity (to be measured on real hardware)

The compose memory limits total about 6 GiB for the host and about 3.9 GiB for the local stack. Local measurements from the drill are in the handover
document; they do not predict production traffic. Single-host observability is recoverable, not highly available: expect an RTO of host-start plus
restore time, and an RPO equal to the last verified backup plus the telemetry gap during backups.
