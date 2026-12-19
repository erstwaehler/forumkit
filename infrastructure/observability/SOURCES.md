# Sources and version checks (FK-003C)

Checked 2026-12-18 against upstream release lists (GitHub releases API) and official documentation. Versions were chosen at least ~2 weeks old and
validated by running them together; digests are the OCI index digests resolved with `skopeo inspect --raw` and confirmed present in the local image.

| Component | Pinned | Newest seen | Notes |
| --- | --- | --- | --- |
| OpenTelemetry Collector contrib | 0.166.0 | 0.167.0 (2026-12-11) | `file_storage`, `bearertokenauth` (`filename`), `redaction`, `otlp_http`/`otlp_grpc` exporters with persistent queues. The `prometheusremotewrite` exporter has no persistent queue, so metrics use Prometheus' native OTLP receiver instead. |
| Prometheus | v3.16.0 | v3.17.0 (2026-12-11) | `--web.enable-otlp-receiver`, `promtool tsdb list`, `tsdb create-blocks-from openmetrics`. |
| Loki | 3.7.11 | 3.7.11 | Native OTLP log ingestion; `-verify-config`; `/flush`. Only the first `-config.file` is loaded (comma lists do not merge) so one file with `-config.expand-env`. |
| Tempo | 3.1.1 | 3.1.2 (2026-12-10) | Monolithic `-target=all`, no Kafka. `live_store.{max_trace_idle,max_trace_live,flush_check_period,flush_op_timeout}` and `backend_worker.compaction.block_retention` verified in the running effective config (`/status/config`). 3.1.2 is eight days old; adopt after a drill. |
| Grafana | 13.3.2 | 13.4.0 (2026-12-08) | Provisioned datasources/dashboards; plugin preinstall and analytics disabled. |
| Alertmanager | v0.35.0 | v0.35.1 (2026-11-24) | — |

Documentation consulted: Tempo deployment modes and live-store/config reference (grafana.com/docs/tempo/latest), Loki storage/WAL/retention
(grafana.com/docs/loki/latest), Prometheus storage/OTLP/promtool (prometheus.io/docs), OpenTelemetry Collector resiliency and internal telemetry
(opentelemetry.io/docs/collector), S3 conditional writes and versioning (docs.aws.amazon.com/AmazonS3), plus the FK-003 source notes
(`docs/architecture/fk-003-source-notes.md`). Findings that differ from the FK-003 proposal are listed in the handover document.
