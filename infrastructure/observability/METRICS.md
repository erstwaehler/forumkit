# ForumKit observability metrics

## Application metrics

| Signal | Name | Source and scope |
| --- | --- | --- |
| Core RPC duration in seconds | `forumkit_rpc_request_duration_seconds` | [Registration](../../services/core/src/lib.rs#L14) and [observation](../../services/core/src/lib.rs#L59). The only instrumented method is `core / GetServiceInfo`. |
| Prometheus histogram series | `forumkit_rpc_request_duration_seconds_bucket`, `forumkit_rpc_request_duration_seconds_sum`, `forumkit_rpc_request_duration_seconds_count` | The [Core endpoint](../../services/core/src/main.rs#L93) exposes the histogram after the first handled RPC. The Collector scrapes it and exports metrics via OTLP to Prometheus. |
| Recorded application signals | `service_method:forumkit_rpc_request_duration_seconds_count:rate5m`, `service_method:forumkit_rpc_request_duration_seconds:p50_5m`, `service_method:forumkit_rpc_request_duration_seconds:p95_5m`, `service_method:forumkit_rpc_request_duration_seconds:p99_5m`, `service:forumkit_rpc_request_duration_seconds:p95_5m` | [Application rules](config/prometheus/rules/application.yml) calculate request rate and quantiles from five-minute rates. The coverage dashboard counts current raw histogram series and all current `forumkit_*` series. |

### OTLP naming check

Verified 2026-12-18 on the pinned stack: a synthetic OTLP histogram named `forumkit_rpc_request_duration_seconds` with `service`/`method` attributes, sent through the
authenticated Collector, arrives in Prometheus as `forumkit_rpc_request_duration_seconds_bucket{le}`, `_sum` and `_count` with labels `service`, `method` and
`job` (from the resource `service.name`). **Not yet verified:** the same names from a real Core process scraped by the Collector's Prometheus receiver
(`job` would then be `forumkit-core`); Core was not run in this milestone. Exercise Core's `GetServiceInfo` against an authorized local instance, let one scrape
and rule evaluation pass, and confirm `service="core"`, `method="GetServiceInfo"` survive.

## Stack-health metrics

The [scrape configuration](config/prometheus/prometheus.yml) defines the stack jobs. “Rules” below means the exact names also appear in [stack-health rules](config/prometheus/rules/stack-health.yml) or their [test inputs](tests/rules/stack-health.test.yml). This verifies consistency with rule coverage. The live name lists captured from the running stack are in `tests/rules/verified-metrics/`. Metrics backed by upstream source only are marked **unverified until first live check**. Some labeled counters appear only once their event occurs.

| Component | Dashboard metrics | Evidence |
| --- | --- | --- |
| Scrape targets | `up` for `prometheus`, `otel-collector`, `loki`, `tempo`, `alertmanager`, `grafana` | Rules and configured scrape jobs |
| Collector intake | `otelcol_receiver_accepted_spans`, `otelcol_receiver_accepted_metric_points`, `otelcol_receiver_accepted_log_records`, `otelcol_receiver_refused_spans`, `otelcol_receiver_refused_metric_points`, `otelcol_receiver_refused_log_records` | Rules and the [pinned receiver helper](https://github.com/open-telemetry/opentelemetry-collector/blob/v0.166.0/receiver/receiverhelper/documentation.md). The accepted metric points and log records names are unverified until first live check. The local Collector counter names use no `_total` suffix. |
| Collector queue | `otelcol_exporter_queue_size`, `otelcol_exporter_queue_capacity` | Rules. The dashboard shows the maximum exporter utilization per instance. |
| Prometheus storage and ingest | `prometheus_tsdb_storage_blocks_bytes`, `prometheus_tsdb_wal_storage_size_bytes`, `prometheus_tsdb_retention_limit_bytes`, `prometheus_tsdb_head_series`, `prometheus_tsdb_head_samples_appended_total` | Rules for storage and series. Ingest is defined in [Prometheus v3.16.0](https://github.com/prometheus/prometheus/blob/v3.16.0/tsdb/head.go) and unverified until first live check. |
| Loki intake and storage | `loki_distributor_lines_received_total`, `loki_discarded_samples_total`, `loki_ingester_chunks_flushed_total`, `loki_ingester_chunks_flush_failures_total`, `loki_ingester_wal_disk_full_failures_total` | Rules for discards and failures. Successful [ingest](https://github.com/grafana/loki/blob/v3.7.11/pkg/loghttp/push/push.go) and [flushes](https://github.com/grafana/loki/blob/v3.7.11/pkg/ingester/metrics.go) are defined in Loki v3.7.11 and unverified until first live check. |
| Tempo intake and storage | `tempo_distributor_spans_received_total`, `tempo_receiver_refused_spans`, `tempo_live_store_local_blocks_flushed_total`, `tempo_live_store_local_failed_flushes_total`, `tempo_live_store_failed_completions_total`, `tempodb_compaction_errors_total`, `tempodb_retention_errors_total` | Rules for refusals and errors. Successful [ingest](https://github.com/grafana/tempo/blob/v3.1.1/modules/distributor/distributor.go) and [local block flushes](https://github.com/grafana/tempo/blob/v3.1.1/modules/livestore/complete_block_lifecycle.go) are defined in Tempo v3.1.1 and unverified until first live check. |
| Alertmanager | `alertmanager_notifications_failed_total`, `alertmanager_config_last_reload_successful` | Rules |
| Grafana request traffic | `grafana_http_request_duration_seconds_count` | Histogram in [Grafana v13.3.2](https://github.com/grafana/grafana/blob/v13.3.2/pkg/middleware/request_metrics.go). Unverified until first live check. |

Compare the names with each service's `/metrics` output or with Prometheus `/api/v1/label/__name__/values` after scraping. Then run [check-dashboards.sh](tests/rules/check-dashboards.sh) with `GRAFANA_PASSWORD_FILE` or `O11Y_DATA_DIR` pointing to the local secret location. The check validates dashboard JSON, Grafana search and provisioning logs, and Prometheus query execution. A successful empty query is valid and does not establish that its metric exists. Trigger the relevant event to verify any absent lazy counter.

## Label cardinality

| Label | Bound |
| --- | --- |
| `service`, `method` | One value each in current Core code: `core` and `GetServiceInfo`. Future values come from the static service and method definitions. |
| `le` | Eleven finite default histogram boundaries plus `+Inf`. Together with sum and count, one service/method pair produces up to 14 histogram series per unique scrape or OTLP resource-label set. |
| `job` | Six configured stack jobs. |
| `instance` | One per configured target in the local single-instance stack. Keep target identities tied to deployed instances. |

Stack panels use only `job` and `instance` where a label is needed. Log and trace ingest counters are aggregated by instance. The trace search shows trace ID, root service, root operation name and duration. Trace IDs stay in Tempo results and are never metric labels.

## Pending signals

The [catalog](pending/signals.yml) is the source for the coverage dashboard's pending text panels. Update their text when editing the catalog. All signals below have status `pending-instrumentation`. The [commented rule templates](pending/rules.template.yml) live outside the Prometheus rule glob. CloudWatch names describe native metrics and establish no ForumKit ingestion path.

| Signal | Intended source | Expected metric |
| --- | --- | --- |
| ECS and Auto Scaling capacity | [ECS](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/available-metrics.html) and [Auto Scaling](https://docs.aws.amazon.com/autoscaling/ec2/userguide/ec2-auto-scaling-metrics.html) | `AWS/ECS CPUUtilization`, `MemoryUtilization`, `AWS/AutoScaling GroupDesiredCapacity`, `GroupInServiceInstances` |
| Database pool saturation | Application instrumentation | Unverified |
| Aurora connections and replica lag | [Aurora](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.AuroraMonitoring.Metrics.html) | `AWS/RDS DatabaseConnections`, `AuroraReplicaLag` |
| SQS age, depth and dead-letter queue | [SQS](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-available-cloudwatch-metrics.html) | `AWS/SQS ApproximateAgeOfOldestMessage`, `ApproximateNumberOfMessagesVisible` (including on the DLQ), `ApproximateNumberOfMessagesNotVisible` |
| Solver job duration | Solver job instrumentation | Unverified |
| SES delivery | [SES event metrics](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-retrieving-cloudwatch.html) | `AWS/SES Delivery`, `Bounce`, `Complaint` |
| Check-in health | Check-in instrumentation | Unverified |
| Cost and host capacity | [Billing](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/monitor_estimated_charges_with_cloudwatch.html) and [EC2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/viewing_metrics_with_cloudwatch.html) | `AWS/Billing EstimatedCharges`, `AWS/EC2 CPUUtilization` |
| gRPC status and error rate | gRPC server instrumentation | Unverified |

## Known gaps

- Core exports traces when [`OTEL_EXPORTER_OTLP_ENDPOINT` is set](../../crates/telemetry/src/lib.rs#L17). The Bun BFF [forwards trace context](../../apps/web/src/server/core.functions.ts#L17) and emits no spans.
- Lambda runs outside the VPC in the proposed design. The export bridge to the private Collector is unresolved.
- Identity, Mailer and Solver emit no application metrics. Core has no gRPC status label or error counter.
- The stack has no `node_exporter`. Host disk, EBS and CPU alert coverage requires native AWS alarms, with a host agent or equivalent source for filesystem free space.
