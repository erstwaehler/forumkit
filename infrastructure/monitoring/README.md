# Monitoring foundation

Local optional files currently live in `infrastructure/compose/observability/` and are enabled with `just dev-observe`. The local Collector accepts OTLP traces; Prometheus scrapes only the Core's private metrics endpoint; Grafana is loopback-only and uses synthetic data.

Production CloudWatch, Loki/Tempo, retention, access, sampling, alert rules and budget alarms are unresolved. Monitoring must remain optional for the basic local stack and must not export participant payloads or personal identifiers.
