#!/usr/bin/env bash
# FK-003C: real TLS 1.3 / mTLS / bearer-token ingestion test for the PINNED OpenTelemetry Collector.
#
# Runs ONLY the Collector (host profile, then host profile + mTLS overlay) from the pinned image digest on
# loopback ports 34317 (gRPC) / 34318 (HTTP) / 34133 (health), with a throwaway CA, server and client
# certificates and a random token generated in an owner-only temporary directory that is removed on exit.
# Only synthetic payloads are sent. No AWS, no network access other than the already-pinned local image.
#
# A test-local override (mounted next to, never inside, the repository config) replaces ONLY the exporters with the
# `debug` exporter so that nothing needs backends and accepted telemetry can be inspected after sanitization. The
# receivers, TLS, authentication and processors under test are the production configuration files, unmodified.
#
# stdout: one JSON document (the evidence). stderr: progress logs. Exit: 0 all cases passed, 1 a case failed,
# 3 precondition not met (tool/image/port missing).
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OBS_DIR="$(cd "${SCRIPT_DIR}/../../infrastructure/observability" && pwd)"
ENGINE="${O11Y_ENGINE:-podman}"
PORT_GRPC=34317
PORT_HTTP=34318
PORT_HEALTH=34133
NAME="forumkit-o11y-tlscheck-$$"
GRPC_PATH="/opentelemetry.proto.collector.trace.v1.TraceService/Export"

log() { printf '[tls-check] %s\n' "$*" >&2; }
die() {
  log "precondition failed: $*"
  exit 3
}

for tool in curl openssl jq awk "${ENGINE}"; do
  command -v "${tool}" >/dev/null 2>&1 || die "missing tool: ${tool}"
done
for port in "${PORT_GRPC}" "${PORT_HTTP}" "${PORT_HEALTH}"; do
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${port}\$"; then
    die "port ${port} is already in use"
  fi
done

# shellcheck disable=SC1091
set -a && . "${OBS_DIR}/versions.env" && set +a
IMAGE="${OTELCOL_IMAGE}@${OTELCOL_DIGEST}"
"${ENGINE}" image exists "${IMAGE}" 2>/dev/null || die "pinned image is not present locally: ${IMAGE}"

WORK="$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/o11y-tls-check.XXXXXX")"
chmod 700 "${WORK}"
CASES="${WORK}/cases.jsonl"
: >"${CASES}"

cleanup() {
  "${ENGINE}" rm -f "${NAME}" >/dev/null 2>&1 || true
  case "${WORK}" in
    "${XDG_RUNTIME_DIR:-/tmp}"/o11y-tls-check.*) rm -rf -- "${WORK}" ;;
  esac
}
trap cleanup EXIT

# ---------------------------------------------------------------------------------------------------------------
# Throwaway PKI: one ingestion CA (server + client), a second unrelated CA for the negative mTLS case.
# ---------------------------------------------------------------------------------------------------------------
mkdir -p "${WORK}/tls" "${WORK}/client" "${WORK}/queue" "${WORK}/targets" "${WORK}/override"
gen_ca() { # name
  openssl ecparam -name prime256v1 -genkey -noout -out "${WORK}/$1.key" 2>/dev/null
  openssl req -x509 -new -key "${WORK}/$1.key" -sha256 -days 1 -subj "/CN=forumkit-tls-check-$1" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -out "${WORK}/$1.crt" 2>/dev/null
}
issue() { # ca name out-dir extended-key-usage extra-extension-line
  local ca=$1 name=$2 dir=$3 eku=$4 extra=$5
  openssl ecparam -name prime256v1 -genkey -noout -out "${dir}/${name}.key" 2>/dev/null
  openssl req -new -key "${dir}/${name}.key" -subj "/CN=forumkit-tls-check-${name}" \
    -out "${WORK}/${name}.csr" 2>/dev/null
  printf 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=%s\n%s\n' "${eku}" "${extra}" \
    >"${WORK}/${name}.ext"
  openssl x509 -req -in "${WORK}/${name}.csr" -CA "${WORK}/${ca}.crt" -CAkey "${WORK}/${ca}.key" \
    -CAcreateserial -days 1 -sha256 -extfile "${WORK}/${name}.ext" -out "${dir}/${name}.crt" 2>/dev/null
}
gen_ca ca
gen_ca other-ca
issue ca server "${WORK}/tls" serverAuth "subjectAltName=IP:127.0.0.1,DNS:localhost"
issue ca client "${WORK}/client" clientAuth ""
issue other-ca client-other "${WORK}/client" clientAuth ""
cp "${WORK}/ca.crt" "${WORK}/tls/client-ca.crt"
CA="${WORK}/ca.crt"
TOKEN="$(openssl rand -hex 24)"
WRONG_TOKEN="$(openssl rand -hex 24)"
mkdir -p "${WORK}/ingest"
printf '%s' "${TOKEN}" >"${WORK}/ingest/token"

# Test-local exporter override (see header). Applied last so it wins over common.yaml.
cat >"${WORK}/override/debug.yaml" <<'YAML'
exporters:
  debug:
    verbosity: detailed
service:
  pipelines:
    traces:
      exporters: [debug]
    metrics:
      exporters: [debug]
    logs:
      exporters: [debug]
YAML
# A gRPC message frame with an empty protobuf message: valid ExportTraceServiceRequest with no spans.
printf '\0\0\0\0\0' >"${WORK}/empty-grpc.bin"

# ---------------------------------------------------------------------------------------------------------------
# Synthetic OTLP/JSON payloads (no participant data of any kind; markers are random-free fixed strings).
# ---------------------------------------------------------------------------------------------------------------
RES='"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"tls-check-synthetic"}}]}'
cat >"${WORK}/trace.json" <<JSON
{"resourceSpans":[{${RES},"scopeSpans":[{"scope":{"name":"tls-check"},"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"synthetic-span","kind":1,"startTimeUnixNano":"1700000000000000000","endTimeUnixNano":"1700000001000000000","attributes":[{"key":"rpc.service","value":{"stringValue":"forumkit.synthetic.Check"}}]}]}]}]}
JSON
cat >"${WORK}/metric.json" <<JSON
{"resourceMetrics":[{${RES},"scopeMetrics":[{"scope":{"name":"tls-check"},"metrics":[{"name":"forumkit_tls_check_gauge","gauge":{"dataPoints":[{"asDouble":1,"timeUnixNano":"1700000000000000000"}]}}]}]}]}
JSON
cat >"${WORK}/log.json" <<JSON
{"resourceLogs":[{${RES},"scopeLogs":[{"scope":{"name":"tls-check"},"logRecords":[{"timeUnixNano":"1700000000000000000","severityText":"INFO","body":{"stringValue":"synthetic tls check log"}}]}]}]}
JSON
# Deliberately unsafe synthetic attributes. "tlscheckmarker" must never appear in anything the Collector emits.
cat >"${WORK}/unsafe-trace.json" <<JSON
{"resourceSpans":[{${RES},"scopeSpans":[{"scope":{"name":"tls-check"},"spans":[{"traceId":"6c9fff8808149214e370c744924ad71d","spanId":"fff2ac8fd4d2c285","name":"synthetic-unsafe-span","kind":1,"startTimeUnixNano":"1700000000000000000","endTimeUnixNano":"1700000001000000000","attributes":[
{"key":"user.email","value":{"stringValue":"tlscheckmarker-a@example.invalid"}},
{"key":"participant.ref","value":{"stringValue":"tlscheckmarker-b"}},
{"key":"custom.free.note","value":{"stringValue":"tlscheckmarker-c"}},
{"key":"http.url","value":{"stringValue":"https://example.invalid/?tlscheckmarker-d"}},
{"key":"exception.message","value":{"stringValue":"tlscheckmarker-e"}},
{"key":"rpc.method","value":{"stringValue":"tlscheckmarker-f@example.invalid"}},
{"key":"rpc.service","value":{"stringValue":"forumkit.synthetic.Check"}}]}]}]}]}
JSON
cat >"${WORK}/unsafe-log.json" <<JSON
{"resourceLogs":[{${RES},"scopeLogs":[{"scope":{"name":"tls-check"},"logRecords":[{"timeUnixNano":"1700000000000000000","severityText":"INFO","body":{"stringValue":"password tlscheckmarker-g"}}]}]}]}
JSON
printf '{"resourceSpans":[' >"${WORK}/malformed.json"

# ---------------------------------------------------------------------------------------------------------------
# Case bookkeeping
# ---------------------------------------------------------------------------------------------------------------
PASS=0
FAIL=0
add_case() { # profile protocol name expected actual detail latency_ms
  local ok=false
  if match "$4" "$5"; then ok=true; fi
  if [[ "${ok}" == true ]]; then PASS=$((PASS + 1)); else FAIL=$((FAIL + 1)); fi
  log "$([[ "${ok}" == true ]] && echo PASS || echo FAIL) [$1/$2] $3 expected=$4 actual=$5"
  jq -nc --arg profile "$1" --arg protocol "$2" --arg name "$3" --arg expected "$4" --arg actual "$5" \
    --arg detail "$6" --argjson ok "${ok}" --arg ms "${7:-}" \
    '{profile:$profile,protocol:$protocol,name:$name,expected:$expected,actual:$actual,pass:$ok,detail:$detail}
     + (if $ms == "" then {} else {latency_ms:($ms|tonumber)} end)' >>"${CASES}"
}
# expected: 2xx | <exact> | not2xx | fail (no HTTP response at all) | true | false
match() {
  case "$1" in
    2xx) [[ "$2" =~ ^2[0-9][0-9]$ ]] ;;
    not2xx) ! [[ "$2" =~ ^2[0-9][0-9]$ ]] ;;
    *) [[ "$1" == "$2" ]] ;;
  esac
}
to_ms() { awk -v s="$1" 'BEGIN{printf "%.0f", s*1000}'; }

# curl wrapper: prints "<http_code> <seconds> <curl_exit>"; never fails the script.
curl_http() {
  local out rc=0
  out="$(curl -sS -o /dev/null --max-time 10 -w '%{http_code} %{time_total}' --cacert "${CA}" "$@" 2>/dev/null)" || rc=$?
  printf '%s %s\n' "${out:-000 0}" "${rc}"
}
http_case() { # profile name expected path payload-file curl-args...
  local profile=$1 name=$2 expected=$3 path=$4 body=$5
  shift 5
  local code secs rc
  read -r code secs rc <<<"$(curl_http -X POST -H 'Content-Type: application/json' --data-binary "@${body}" \
    "$@" "https://127.0.0.1:${PORT_HTTP}${path}")"
  [[ "${expected}" == fail ]] && expected=000
  add_case "${profile}" http "${name}" "${expected}" "${code}" "curl_exit=${rc}" "$(to_ms "${secs}")"
}
grpc_case() { # profile name expected-grpc-status|fail curl-args...
  local profile=$1 name=$2 expected=$3
  shift 3
  local hdr="${WORK}/grpc.hdr" code secs rc status actual
  : >"${hdr}"
  local out="" rc2=0
  out="$(curl -sS --http2 -o /dev/null -D "${hdr}" --max-time 10 -w '%{http_code} %{time_total}' --cacert "${CA}" \
    -H 'Content-Type: application/grpc' -H 'TE: trailers' --data-binary "@${WORK}/empty-grpc.bin" "$@" \
    "https://127.0.0.1:${PORT_GRPC}${GRPC_PATH}" 2>/dev/null)" || rc2=$?
  read -r code secs <<<"${out:-000 0}"
  rc="${rc2}"
  status="$(grep -i '^grpc-status:' "${hdr}" | tail -1 | tr -d '\r ' | cut -d: -f2 || true)"
  if [[ "${expected}" == fail ]]; then
    actual="$([[ "${code}" == 000 && -z "${status}" ]] && echo fail || echo "http${code}/grpc${status:-none}")"
  else
    actual="${status:-none}"
  fi
  add_case "${profile}" grpc "${name}" "${expected}" "${actual}" "http=${code} curl_exit=${rc}" "$(to_ms "${secs}")"
}
AUTH=(-H "Authorization: Bearer ${TOKEN}")
BAD_AUTH=(-H "Authorization: Bearer ${WRONG_TOKEN}")
CLIENT_CERT=(--cert "${WORK}/client/client.crt" --key "${WORK}/client/client.key")
OTHER_CERT=(--cert "${WORK}/client/client-other.crt" --key "${WORK}/client/client-other.key")

# ---------------------------------------------------------------------------------------------------------------
# Collector lifecycle
# ---------------------------------------------------------------------------------------------------------------
now_ms() { date +%s%3N; }
START_MS_HOST=0
START_MS_MTLS=0
start_collector() { # profile -> sets START_MS_<profile>
  local profile=$1 cmd userns=() began elapsed
  cmd=(--config=/etc/otelcol/common.yaml --config=/etc/otelcol/host.yaml)
  [[ "${profile}" == mtls ]] && cmd+=(--config=/etc/otelcol/host-mtls.overlay.yaml)
  cmd+=(--config=/etc/otelcol-test/debug.yaml)
  [[ "${ENGINE}" == podman ]] && userns=(--userns=keep-id)
  "${ENGINE}" rm -f "${NAME}" >/dev/null 2>&1 || true
  began="$(now_ms)"
  # Same hardening and mount layout as compose.host.yml; ports are the test ports on loopback only.
  "${ENGINE}" run -d --name "${NAME}" ${userns[@]+"${userns[@]}"} --user "$(id -u):$(id -g)" \
    --read-only --tmpfs /tmp:mode=1777,size=64m --cap-drop ALL --security-opt no-new-privileges \
    --security-opt label=disable --memory 768m \
    -p "127.0.0.1:${PORT_GRPC}:4317" -p "127.0.0.1:${PORT_HTTP}:4318" -p "127.0.0.1:${PORT_HEALTH}:13133" \
    -v "${OBS_DIR}/config/collector:/etc/otelcol:ro" \
    -v "${WORK}/override:/etc/otelcol-test:ro" \
    -v "${WORK}/queue:/var/lib/otelcol/queue" \
    -v "${WORK}/targets:/etc/otelcol/targets:ro" \
    -v "${WORK}/ingest:/run/secrets/ingest:ro" \
    -v "${WORK}/tls:/run/secrets/tls:ro" \
    "${IMAGE}" "${cmd[@]}" >/dev/null
  local deadline=$((began + 60000))
  until [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${PORT_HEALTH}/" 2>/dev/null || true)" == 200 ]]; do
    if [[ "$(now_ms)" -gt "${deadline}" ]]; then
      "${ENGINE}" logs "${NAME}" 2>&1 | tail -20 >&2
      die "collector (${profile}) did not become healthy within 60 s"
    fi
    sleep 0.2
  done
  elapsed=$(($(now_ms) - began))
  log "collector ${profile} healthy after ${elapsed} ms"
  if [[ "${profile}" == mtls ]]; then START_MS_MTLS="${elapsed}"; else START_MS_HOST="${elapsed}"; fi
}

tls_handshake_case() { # profile name port expected(true|false) openssl-version-flag
  local profile=$1 name=$2 port=$3 expected=$4 flag=$5 out actual=false
  out="$(timeout 10 openssl s_client -connect "127.0.0.1:${port}" -CAfile "${CA}" "${flag}" -brief </dev/null 2>&1 || true)"
  local want="${flag#-tls}"
  want="TLSv${want/1_/1.}"
  if grep -q "Protocol version: ${want}" <<<"${out}"; then actual=true; fi
  add_case "${profile}" tls "${name}" "${expected}" "${actual}" "negotiated ${want}: ${actual}" ""
}

binding_case() { # profile
  local profile=$1 mappings listeners
  mappings="$("${ENGINE}" port "${NAME}" | sort | tr '\n' ';')"
  listeners="$(ss -ltn | awk '{print $4}' | grep -E ":(${PORT_GRPC}|${PORT_HTTP}|${PORT_HEALTH})\$" | sort | tr '\n' ';')"
  local expected_map="13133/tcp -> 127.0.0.1:${PORT_HEALTH};4317/tcp -> 127.0.0.1:${PORT_GRPC};4318/tcp -> 127.0.0.1:${PORT_HTTP};"
  add_case "${profile}" binding published-ports-exactly-otlp-and-health "${expected_map}" "${mappings}" "listeners=${listeners}" ""
  local exposed=false
  # The Collector's own telemetry port (8888) and any other container port must not be reachable from the host.
  if curl -s -o /dev/null --max-time 2 "http://127.0.0.1:8888/metrics"; then exposed=true; fi
  add_case "${profile}" binding collector-self-metrics-port-8888-not-published false "${exposed}" "127.0.0.1:8888" ""
}

# ---------------------------------------------------------------------------------------------------------------
# Profile 1: host (TLS 1.3 + bearer token; client certificates NOT required)
# ---------------------------------------------------------------------------------------------------------------
log "starting host profile on pinned image ${OTELCOL_VERSION}"
start_collector host

P=host
tls_handshake_case "${P}" tls13-accepted-4318 "${PORT_HTTP}" true -tls1_3
tls_handshake_case "${P}" tls13-accepted-4317 "${PORT_GRPC}" true -tls1_3
tls_handshake_case "${P}" tls12-refused-4318 "${PORT_HTTP}" false -tls1_2
tls_handshake_case "${P}" tls12-refused-4317 "${PORT_GRPC}" false -tls1_2
read -r code secs rc <<<"$(curl_http --tls-max 1.2 -X POST --data-binary "@${WORK}/trace.json" \
  -H "Content-Type: application/json" "${AUTH[@]}" "https://127.0.0.1:${PORT_HTTP}/v1/traces")"
add_case "${P}" http tls12-client-with-valid-token-refused 000 "${code}" "curl_exit=${rc}" "$(to_ms "${secs}")"

read -r code secs rc <<<"$(curl_http -X POST -H 'Content-Type: application/json' --data-binary "@${WORK}/trace.json" \
  "${AUTH[@]}" "http://127.0.0.1:${PORT_HTTP}/v1/traces")"
add_case "${P}" http plaintext-http-to-tls-port-not-accepted not2xx "${code}" "curl_exit=${rc}" "$(to_ms "${secs}")"
rc=0
out="$(curl -sS --http2-prior-knowledge -o /dev/null -D "${WORK}/h2c.hdr" --max-time 5 -w '%{http_code}' \
  -H 'Content-Type: application/grpc' --data-binary "@${WORK}/empty-grpc.bin" "${AUTH[@]}" \
  "http://127.0.0.1:${PORT_GRPC}${GRPC_PATH}" 2>/dev/null)" || rc=$?
status="$(grep -i '^grpc-status:' "${WORK}/h2c.hdr" 2>/dev/null | tail -1 | tr -d '\r ' | cut -d: -f2 || true)"
add_case "${P}" grpc plaintext-h2c-to-tls-port-not-accepted true "$([[ "${status}" != 0 ]] && echo true || echo false)" \
  "http=${out:-000} grpc_status=${status:-none} curl_exit=${rc}" ""

http_case "${P}" valid-token-trace 2xx /v1/traces "${WORK}/trace.json" "${AUTH[@]}"
http_case "${P}" valid-token-metric 2xx /v1/metrics "${WORK}/metric.json" "${AUTH[@]}"
http_case "${P}" valid-token-log 2xx /v1/logs "${WORK}/log.json" "${AUTH[@]}"
http_case "${P}" valid-token-with-optional-client-cert-still-accepted 2xx /v1/traces "${WORK}/trace.json" \
  "${AUTH[@]}" "${CLIENT_CERT[@]}"
http_case "${P}" missing-token 401 /v1/traces "${WORK}/trace.json"
http_case "${P}" wrong-token 401 /v1/traces "${WORK}/trace.json" "${BAD_AUTH[@]}"
http_case "${P}" malformed-body-valid-token 400 /v1/traces "${WORK}/malformed.json" "${AUTH[@]}"
grpc_case "${P}" valid-token 0 "${AUTH[@]}"
grpc_case "${P}" missing-token 16
grpc_case "${P}" wrong-token 16 "${BAD_AUTH[@]}"
binding_case "${P}"

# Sanitization at the receiver boundary: send deliberately unsafe synthetic attributes and inspect the output.
http_case "${P}" unsafe-attributes-trace-accepted 2xx /v1/traces "${WORK}/unsafe-trace.json" "${AUTH[@]}"
http_case "${P}" unsafe-log-body-accepted 2xx /v1/logs "${WORK}/unsafe-log.json" "${AUTH[@]}"
log "waiting for the batch processor (5 s timeout) before reading the Collector output"
sleep 9
LOGS="$("${ENGINE}" logs "${NAME}" 2>&1 || true)"
count() { grep -c -- "$1" <<<"${LOGS}" || true; }
# Exact surviving attribute KEYS of the unsafe span (values are never recorded in the evidence).
SURVIVORS="$(jq -rR 'fromjson? | select((.msg // "") | contains("synthetic-unsafe-span")) | .msg' <<<"${LOGS}" 2>/dev/null |
  awk '/synthetic-unsafe-span/{f=1} f&&/^Attributes:/{a=1;next} a&&/^ResourceSpans/{exit} a&&/^ *-> /{sub(/^ *-> /,"");sub(/:.*/,"");print}' |
  sort | paste -sd, -)"
add_case "${P}" sanitize unsafe-span-surviving-attribute-keys \
  "redaction.masked.count,redaction.redacted.count,rpc.method,rpc.service" "${SURVIVORS}" \
  "6 unsafe attributes sent: 3 removed by the allow-list, 2 deleted by transform, 1 allowed key with an e-mail value masked; plus 1 allowed attribute" ""
add_case "${P}" sanitize unsafe-markers-absent-from-collector-output 0 "$(count tlscheckmarker)" \
  "occurrences of the 6 unsafe synthetic markers in debug output + logs" ""
add_case "${P}" sanitize synthetic-spans-did-reach-debug-output true "$([[ "$(count synthetic-unsafe-span)" -gt 0 ]] && echo true || echo false)" \
  "positive control: the unsafe span name itself was exported, so the absence above is meaningful" ""
add_case "${P}" sanitize allowed-attribute-rpc.service-kept true "$([[ "$(count 'rpc.service')" -gt 0 ]] && echo true || echo false)" \
  "allow-listed attribute survives" ""
add_case "${P}" sanitize bearer-token-absent-from-collector-logs 0 "$(grep -c -- "${TOKEN}" <<<"${LOGS}" || true)" \
  "occurrences of the generated token in container logs" ""
add_case "${P}" sanitize log-body-with-password-word-redacted true "$([[ "$(count '\[redacted\]')" -gt 0 ]] && echo true || echo false)" \
  "transform/drop-free-form replaced the body" ""

# ---------------------------------------------------------------------------------------------------------------
# Profile 2: host + mTLS overlay (client certificate signed by the ingestion CA REQUIRED, plus the token)
# ---------------------------------------------------------------------------------------------------------------
log "restarting with the mTLS overlay"
start_collector mtls

P=mtls
tls_handshake_case "${P}" tls12-refused-4318 "${PORT_HTTP}" false -tls1_2
http_case "${P}" no-client-cert-with-valid-token fail /v1/traces "${WORK}/trace.json" "${AUTH[@]}"
http_case "${P}" client-cert-from-other-ca-with-valid-token fail /v1/traces "${WORK}/trace.json" "${AUTH[@]}" "${OTHER_CERT[@]}"
http_case "${P}" valid-client-cert-valid-token-trace 2xx /v1/traces "${WORK}/trace.json" "${AUTH[@]}" "${CLIENT_CERT[@]}"
http_case "${P}" valid-client-cert-valid-token-metric 2xx /v1/metrics "${WORK}/metric.json" "${AUTH[@]}" "${CLIENT_CERT[@]}"
http_case "${P}" valid-client-cert-valid-token-log 2xx /v1/logs "${WORK}/log.json" "${AUTH[@]}" "${CLIENT_CERT[@]}"
http_case "${P}" valid-client-cert-missing-token 401 /v1/traces "${WORK}/trace.json" "${CLIENT_CERT[@]}"
http_case "${P}" valid-client-cert-wrong-token 401 /v1/traces "${WORK}/trace.json" "${BAD_AUTH[@]}" "${CLIENT_CERT[@]}"
http_case "${P}" valid-client-cert-malformed-body 400 /v1/traces "${WORK}/malformed.json" "${AUTH[@]}" "${CLIENT_CERT[@]}"
grpc_case "${P}" no-client-cert-with-valid-token fail "${AUTH[@]}"
grpc_case "${P}" client-cert-from-other-ca-with-valid-token fail "${AUTH[@]}" "${OTHER_CERT[@]}"
grpc_case "${P}" valid-client-cert-valid-token 0 "${AUTH[@]}" "${CLIENT_CERT[@]}"
grpc_case "${P}" valid-client-cert-missing-token 16 "${CLIENT_CERT[@]}"
binding_case "${P}"

# ---------------------------------------------------------------------------------------------------------------
# Evidence (sanitized: no paths, token, key material or certificate contents)
# ---------------------------------------------------------------------------------------------------------------
jq -s \
  --arg image "${OTELCOL_IMAGE}" --arg version "${OTELCOL_VERSION}" --arg digest "${OTELCOL_DIGEST}" \
  --arg date "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg arch "$(uname -m)" --arg engine "$("${ENGINE}" --version)" \
  --arg curl "$(curl -V | head -1 | cut -d' ' -f1-2)" --arg openssl "$(openssl version | cut -d' ' -f1-2)" \
  --argjson host_ms "${START_MS_HOST}" --argjson mtls_ms "${START_MS_MTLS}" \
  --argjson pass "${PASS}" --argjson fail "${FAIL}" '
  {
    schema: "forumkit-o11y-tls-ingestion-evidence/v1",
    status: (if $fail == 0 then "passed" else "failed" end),
    note: "Local rootless-container test with synthetic payloads and a throwaway PKI. Not production evidence.",
    ran_at: $date,
    platform: $arch,
    tools: {container_engine: $engine, curl: $curl, openssl: $openssl},
    collector: {image: $image, version: $version, digest: $digest},
    test_setup: {
      configs_under_test: ["common.yaml", "host.yaml", "host-mtls.overlay.yaml"],
      test_only_override: "exporters replaced by the debug exporter so no backends are needed; receivers, TLS, auth and processors are the production files",
      bind: "127.0.0.1 only",
      ports: {grpc: 34317, http: 34318, health: 34133}
    },
    startup_to_healthy_ms: {host_profile: $host_ms, mtls_profile: $mtls_ms},
    summary: {total: ($pass + $fail), passed: $pass, failed: $fail},
    cases: .,
    not_tested: [
      "Core or any application exporter presenting a client certificate (unverified; only curl was used as a client)",
      "gRPC request bodies with spans: gRPC cases send an empty ExportTraceServiceRequest, which proves TLS, client-cert and bearer-token enforcement and framing but not span content",
      "TLS listeners behind a real private IP, security groups, or ALPN/HTTP2 behaviour of production clients",
      "arm64 runtime (no emulation on the test host)",
      "certificate rotation/reload, revocation, and expiry handling",
      "delivery to Prometheus/Loki/Tempo and the persistent sending queues (exporters were replaced by the debug exporter)"
    ]
  }' "${CASES}"

log "done: ${PASS} passed, ${FAIL} failed"
[[ "${FAIL}" -eq 0 ]]
