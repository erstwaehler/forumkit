#!/usr/bin/env bash
# Validate observability configuration with the pinned upstream images. Needs only a container engine.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
obs="$root/infrastructure/observability"
# shellcheck disable=SC1091
source "$obs/versions.env"
engine="${O11Y_ENGINE:-}"
if [ -z "$engine" ]; then
  if docker compose version >/dev/null 2>&1; then engine=docker; else engine=podman; fi
fi
run() { "$engine" run --rm --security-opt label=disable "$@"; }
scratch="$(mktemp -d)"; trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/queue" "$scratch/targets" "$scratch/tls"
chmod -R 777 "$scratch"
echo -n 'validation-token-not-a-secret' > "$scratch/token"; chmod 644 "$scratch/token"; mkdir -p "$scratch/ingest"; cp "$scratch/token" "$scratch/ingest/token"; chmod 755 "$scratch/ingest"; chmod 644 "$scratch/ingest/token"
for f in server.crt server.key client-ca.crt; do : > "$scratch/tls/$f"; done
fail=0
step() { printf '%-46s' "$1"; shift; if out="$("$@" 2>&1)"; then echo ok; else echo FAILED; echo "$out" | tail -8; fail=1; fi; }

step "collector (local)" run --tmpfs /tmp:mode=1777 -v "$obs/config/collector:/c:ro" -v "$scratch/token:/run/secrets/o11y-ingest-token:ro" \
  -v "$scratch/queue:/var/lib/otelcol/queue" -v "$scratch/targets:/etc/otelcol/targets:ro" \
  "$OTELCOL_IMAGE:$OTELCOL_VERSION" validate --config=/c/common.yaml --config=/c/local.yaml
step "collector (host TLS)" run --tmpfs /tmp:mode=1777 -v "$obs/config/collector:/c:ro" -v "$scratch/ingest:/run/secrets/ingest:ro" \
  -v "$scratch/tls:/run/secrets/tls:ro" -v "$scratch/queue:/var/lib/otelcol/queue" -v "$scratch/targets:/etc/otelcol/targets:ro" \
  "$OTELCOL_IMAGE:$OTELCOL_VERSION" validate --config=/c/common.yaml --config=/c/host.yaml
step "collector (host mTLS overlay)" run --tmpfs /tmp:mode=1777 -v "$obs/config/collector:/c:ro" -v "$scratch/ingest:/run/secrets/ingest:ro" \
  -v "$scratch/tls:/run/secrets/tls:ro" -v "$scratch/queue:/var/lib/otelcol/queue" -v "$scratch/targets:/etc/otelcol/targets:ro" \
  "$OTELCOL_IMAGE:$OTELCOL_VERSION" validate --config=/c/common.yaml --config=/c/host.yaml --config=/c/host-mtls.overlay.yaml
step "loki (filesystem)" run -v "$obs/config/loki:/c:ro" "$LOKI_IMAGE:$LOKI_VERSION" -config.expand-env=true -config.file=/c/loki.yaml -verify-config
step "loki (s3)" run -e LOKI_OBJECT_STORE=s3 -e LOKI_S3_BUCKET=example -e LOKI_S3_KMS_KEY_ARN=arn:aws:kms:eu-central-1:111111111111:key/example \
  -v "$obs/config/loki:/c:ro" "$LOKI_IMAGE:$LOKI_VERSION" -config.expand-env=true -config.file=/c/loki.yaml -verify-config
step "tempo (local)" run -v "$obs/config/tempo:/c:ro" "$TEMPO_IMAGE:$TEMPO_VERSION" -config.file=/c/tempo.yaml -config.expand-env=true -config.verify=true
step "tempo (s3)" run -e TEMPO_BACKEND=s3 -e TEMPO_S3_BUCKET=example -e TEMPO_S3_KMS_KEY_ARN=arn:aws:kms:eu-central-1:111111111111:key/example \
  -v "$obs/config/tempo:/c:ro" "$TEMPO_IMAGE:$TEMPO_VERSION" -config.file=/c/tempo.yaml -config.expand-env=true -config.verify=true
step "prometheus config" run --entrypoint promtool -v "$obs:/o:ro" "$PROMETHEUS_IMAGE:$PROMETHEUS_VERSION" check config /o/config/prometheus/prometheus.yml
step "prometheus rules" run --entrypoint sh -v "$obs:/o:ro" "$PROMETHEUS_IMAGE:$PROMETHEUS_VERSION" -c 'promtool check rules /o/config/prometheus/rules/*.yml'
if ls "$obs"/tests/rules/*.test.yml >/dev/null 2>&1; then
  step "prometheus rule unit tests" run --entrypoint sh -v "$obs:/o:ro" "$PROMETHEUS_IMAGE:$PROMETHEUS_VERSION" -c 'promtool test rules /o/tests/rules/*.test.yml'
fi
step "alertmanager config" run --entrypoint amtool -v "$obs:/o:ro" "$ALERTMANAGER_IMAGE:$ALERTMANAGER_VERSION" check-config /o/config/alertmanager/alertmanager.yml
step "grafana provisioning + dashboards JSON" bash -c "for f in '$obs'/config/grafana/provisioning/*/*.yml; do python3 -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1]))' \"\$f\"; done; for f in '$obs'/config/grafana/dashboards/*.json; do [ -e \"\$f\" ] || continue; jq -e '.uid and .title and (.version != null)' \"\$f\" >/dev/null; done"
step "compose (local profile)" bash -c "cd '$obs/compose' && O11Y_DATA_DIR=/tmp/o11y-validate $engine compose --env-file ../versions.env -f compose.yml --profile full config -q"
# Host overlay: it renders, secrets are mounted as DIRECTORIES (a single-file mount would miss a token rotated by rename),
# no stale single-file mount survives the override, and only the Collector listens on the host's private address.
host_overlay() {
  cd "$obs/compose"
  rendered="$(O11Y_DATA_DIR=/tmp/o11y-validate O11Y_SECRETS_DIR=/tmp/o11y-validate/secrets O11Y_COLLECTOR_BIND=10.0.0.5 \
    LOKI_S3_BUCKET=example-loki LOKI_S3_KMS_KEY_ARN=arn:aws:kms:eu-central-1:111111111111:key/example \
    TEMPO_S3_BUCKET=example-tempo TEMPO_S3_KMS_KEY_ARN=arn:aws:kms:eu-central-1:111111111111:key/example \
    $engine compose --env-file ../versions.env -f compose.yml -f compose.host.yml --profile full config)"
  collector="$(printf '%s\n' "$rendered" | awk '/^  otel-collector:/{f=1;next} /^  [a-z]/{f=0} f')"
  printf '%s\n' "$collector" | grep -q '/run/secrets/ingest' || { echo "token directory mount missing"; return 1; }
  if printf '%s\n' "$collector" | grep -q 'o11y-ingest-token'; then echo "stale single-file token mount present"; return 1; fi
  printf '%s\n' "$collector" | grep -q '/run/secrets/tls' || { echo "tls directory mount missing"; return 1; }
  [ "$(printf '%s\n' "$rendered" | grep -c 'host_ip: 10.0.0.5')" = "2" ] || { echo "expected exactly two ports on the private address"; return 1; }
}
step "compose (host overlay: dir mounts, one private listener)" host_overlay
exit $fail
