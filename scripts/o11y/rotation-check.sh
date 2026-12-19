#!/usr/bin/env bash
# FK-003C: measures whether the PINNED OpenTelemetry Collector picks up a rotated ingestion token and a rotated
# server certificate WITHOUT a restart, using the same mounts as compose.host.yml (token mounted as a single FILE,
# TLS as a DIRECTORY). Throwaway PKI and tokens in an owner-only temp dir; loopback ports 34417/34418/34433 only;
# the exporters are replaced by `debug` (nothing needs backends). Nothing is uploaded and no AWS is used.
#
# stdout: one JSON evidence document. stderr: progress. Exit: 0 every measured expectation held, 1 otherwise,
# 3 precondition missing.
#
#   scenario                                      expectation
#   token overwritten in place (same inode)       new token accepted, old refused, no restart
#   token replaced by atomic rename (file mount)  MEASURED (a file bind mount pins the old inode)
#   token replaced by atomic rename (dir mount)   MEASURED (the layout we recommend if the above fails)
#   server cert replaced, no reload_interval      MEASURED (default: never reloaded)
#   server cert replaced, reload_interval set     new certificate served within the interval
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OBS_DIR="$(cd "${SCRIPT_DIR}/../../infrastructure/observability" && pwd)"
ENGINE="${O11Y_ENGINE:-podman}"
PORT_GRPC=34417
PORT_HTTP=34418
PORT_HEALTH=34433
NAME="forumkit-o11y-rotation-$$"
log() { printf '[rotation-check] %s\n' "$*" >&2; }
die() { log "precondition failed: $*"; exit 3; }

for tool in curl openssl jq awk "${ENGINE}"; do command -v "${tool}" >/dev/null 2>&1 || die "missing tool: ${tool}"; done
for port in "${PORT_GRPC}" "${PORT_HTTP}" "${PORT_HEALTH}"; do
  if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${port}\$"; then die "port ${port} is already in use"; fi
done
# shellcheck disable=SC1091
set -a && . "${OBS_DIR}/versions.env" && set +a
IMAGE="${OTELCOL_IMAGE}@${OTELCOL_DIGEST}"
"${ENGINE}" image exists "${IMAGE}" 2>/dev/null || die "pinned image is not present locally: ${IMAGE}"

WORK="$(mktemp -d "${XDG_RUNTIME_DIR:-/tmp}/o11y-rotation.XXXXXX")"
chmod 700 "${WORK}"
RESULTS="${WORK}/results.jsonl"
: >"${RESULTS}"
cleanup() {
  "${ENGINE}" rm -f "${NAME}" >/dev/null 2>&1 || true
  case "${WORK}" in "${XDG_RUNTIME_DIR:-/tmp}"/o11y-rotation.*) rm -rf -- "${WORK}" ;; esac
}
trap cleanup EXIT

# ---- throwaway PKI -------------------------------------------------------------------------------------------
mkdir -p "${WORK}/tls" "${WORK}/queue" "${WORK}/targets" "${WORK}/override" "${WORK}/tokendir"
openssl ecparam -name prime256v1 -genkey -noout -out "${WORK}/ca.key" 2>/dev/null
openssl req -x509 -new -key "${WORK}/ca.key" -sha256 -days 1 -subj "/CN=forumkit-rotation-ca" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" -out "${WORK}/ca.crt" 2>/dev/null
CA="${WORK}/ca.crt"
issue_server() { # name -> ${WORK}/<name>.{crt,key}
  local name=$1
  openssl ecparam -name prime256v1 -genkey -noout -out "${WORK}/${name}.key" 2>/dev/null
  openssl req -new -key "${WORK}/${name}.key" -subj "/CN=forumkit-rotation-${name}" -out "${WORK}/${name}.csr" 2>/dev/null
  printf 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n' >"${WORK}/${name}.ext"
  openssl x509 -req -in "${WORK}/${name}.csr" -CA "${CA}" -CAkey "${WORK}/ca.key" -CAcreateserial -days 1 -sha256 \
    -extfile "${WORK}/${name}.ext" -out "${WORK}/${name}.crt" 2>/dev/null
}
fingerprint_of() { openssl x509 -noout -fingerprint -sha256 -in "$1" | cut -d= -f2; }
served_fingerprint() {
  timeout 10 openssl s_client -connect "127.0.0.1:${PORT_HTTP}" -servername localhost -CAfile "${CA}" </dev/null 2>/dev/null \
    | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true
}
issue_server one
issue_server two
install_cert() { # name  (atomic rename inside the mounted directory, as a secret agent would do)
  cp "${WORK}/$1.key" "${WORK}/tls/server.key.new"
  cp "${WORK}/$1.crt" "${WORK}/tls/server.crt.new"
  mv -f "${WORK}/tls/server.key.new" "${WORK}/tls/server.key"
  mv -f "${WORK}/tls/server.crt.new" "${WORK}/tls/server.crt"
}

cat >"${WORK}/override/debug.yaml" <<'YAML'
exporters:
  debug:
    verbosity: basic
service:
  pipelines:
    traces:
      exporters: [debug]
    metrics:
      exporters: [debug]
    logs:
      exporters: [debug]
YAML
# Production config now sets reload_interval: 1m. These overrides pin it for the measurement: `noreload` reproduces the
# previous behaviour (interval 0 = never), `reload` shortens it so the test does not wait a minute.
cat >"${WORK}/override/reload.yaml" <<'YAML'
receivers:
  otlp:
    protocols:
      http:
        tls:
          reload_interval: 2s
      grpc:
        tls:
          reload_interval: 2s
YAML
cat >"${WORK}/override/noreload.yaml" <<'YAML'
receivers:
  otlp:
    protocols:
      http:
        tls:
          reload_interval: 0s
      grpc:
        tls:
          reload_interval: 0s
YAML
printf '{"resourceSpans":[]}' >"${WORK}/empty.json"

start_collector() { # token-mount-mode(file|dir) reload(yes|no|default)
  local mode=$1 reload=$2 cmd userns=() tokenmount began
  cmd=(--config=/etc/otelcol/common.yaml --config=/etc/otelcol/host.yaml --config=/etc/otelcol-test/debug.yaml)
  case "${reload}" in
    yes) cmd+=(--config=/etc/otelcol-test/reload.yaml) ;;
    no) cmd+=(--config=/etc/otelcol-test/noreload.yaml) ;;
    default) ;; # the production configuration exactly as shipped (reload_interval: 1m)
  esac
  [[ "${ENGINE}" == podman ]] && userns=(--userns=keep-id)
  if [[ "${mode}" == file ]]; then
    # The superseded layout: a single-file bind mount at the old path (the production config now reads the directory).
    tokenmount="${WORK}/ingest-token:/run/secrets/o11y-ingest-token:ro"
    cmd+=(--config=/etc/otelcol-test/legacyfile.yaml)
    printf 'extensions:\n  bearertokenauth/ingest:\n    filename: /run/secrets/o11y-ingest-token\n' >"${WORK}/override/legacyfile.yaml"
  else
    # The production layout (compose.host.yml): the token lives in a mounted directory, so a rename is visible.
    tokenmount="${WORK}/tokendir:/run/secrets/ingest:ro"
  fi
  "${ENGINE}" rm -f "${NAME}" >/dev/null 2>&1 || true
  began="$(date +%s%3N)"
  "${ENGINE}" run -d --name "${NAME}" ${userns[@]+"${userns[@]}"} --user "$(id -u):$(id -g)" \
    --read-only --tmpfs /tmp:mode=1777,size=64m --cap-drop ALL --security-opt no-new-privileges \
    --security-opt label=disable --memory 768m \
    -p "127.0.0.1:${PORT_GRPC}:4317" -p "127.0.0.1:${PORT_HTTP}:4318" -p "127.0.0.1:${PORT_HEALTH}:13133" \
    -v "${OBS_DIR}/config/collector:/etc/otelcol:ro" -v "${WORK}/override:/etc/otelcol-test:ro" \
    -v "${WORK}/queue:/var/lib/otelcol/queue" -v "${WORK}/targets:/etc/otelcol/targets:ro" \
    -v "${tokenmount}" -v "${WORK}/tls:/run/secrets/tls:ro" \
    "${IMAGE}" "${cmd[@]}" >/dev/null
  until [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${PORT_HEALTH}/" 2>/dev/null || true)" == 200 ]]; do
    if [[ "$(date +%s%3N)" -gt $((began + 60000)) ]]; then
      "${ENGINE}" logs "${NAME}" 2>&1 | tail -20 >&2
      die "collector did not become healthy within 60 s"
    fi
    sleep 0.2
  done
}

status_with() { # token -> http status of an authenticated POST
  curl -sS -o /dev/null --max-time 10 -w '%{http_code}' --cacert "${CA}" -X POST -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $1" --data-binary "@${WORK}/empty.json" "https://127.0.0.1:${PORT_HTTP}/v1/traces" 2>/dev/null || echo 000
}
# Poll until `check` (a function name) succeeds or the deadline passes; echo elapsed seconds or "never".
wait_until() { # timeout_seconds check args...
  local limit=$1 began now
  shift
  began="$(date +%s)"
  while true; do
    if "$@"; then now="$(date +%s)"; echo $((now - began)); return 0; fi
    now="$(date +%s)"
    if [[ $((now - began)) -ge ${limit} ]]; then echo never; return 1; fi
    sleep 1
  done
}
record() { # scenario expectation observed pass(true|false) detail
  jq -nc --arg s "$1" --arg e "$2" --arg o "$3" --argjson p "$4" --arg d "$5" \
    '{scenario:$s,expectation:$e,observed:$o,as_expected:$p,detail:$d}' >>"${RESULTS}"
  log "$([[ "$4" == true ]] && echo OK || echo UNEXPECTED) $1 -> $3"
}
new_token_accepted() { [[ "$(status_with "${NEW}")" == 200 ]]; }
old_token_refused() { [[ "$(status_with "${OLD}")" == 401 ]]; }
new_cert_served() { [[ "$(served_fingerprint)" == "${WANT_FP}" ]]; }

# ---- scenarios -----------------------------------------------------------------------------------------------
OLD="$(openssl rand -hex 24)"
NEW="$(openssl rand -hex 24)"
LIMIT=40

# 1. token overwritten in place (file mount): same inode, content changes.
printf '%s' "${OLD}" >"${WORK}/ingest-token"
install_cert one
start_collector file no
[[ "$(status_with "${OLD}")" == 200 ]] || die "baseline: the original token was not accepted"
printf '%s' "${NEW}" >"${WORK}/ingest-token"
took="$(wait_until "${LIMIT}" new_token_accepted || true)"
refused="$(status_with "${OLD}")"
record "token overwritten in place (file mount)" "new token accepted without restart, old token refused" \
  "new accepted after ${took}s; old token now HTTP ${refused}" \
  "$([[ "${took}" != never && "${refused}" == 401 ]] && echo true || echo false)" "same inode, fsnotify on the file"

# 2. token replaced by atomic rename (file mount): the container keeps the OLD inode.
OLD="$(openssl rand -hex 24)"
NEW="$(openssl rand -hex 24)"
printf '%s' "${OLD}" >"${WORK}/ingest-token"
"${ENGINE}" restart -t 2 "${NAME}" >/dev/null
until [[ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${PORT_HEALTH}/" 2>/dev/null || true)" == 200 ]]; do sleep 0.3; done
[[ "$(status_with "${OLD}")" == 200 ]] || die "baseline 2: the token was not accepted after restart"
printf '%s' "${NEW}" >"${WORK}/ingest-token.new"
mv -f "${WORK}/ingest-token.new" "${WORK}/ingest-token"
took="$(wait_until "${LIMIT}" new_token_accepted || true)"
record "token replaced by atomic rename (file mount)" \
  "MEASURED: a single-file bind mount pins the old inode, so the rename is not seen" \
  "new token accepted: ${took}$([[ "${took}" != never ]] && echo 's')" "true" \
  "$([[ "${took}" == never ]] && echo 'NOT picked up: rotation by rename needs a restart or a directory mount' || echo 'picked up')"
RENAME_FILE_PICKED_UP="${took}"

# 3. token replaced by atomic rename (directory mount).
OLD="$(openssl rand -hex 24)"
NEW="$(openssl rand -hex 24)"
printf '%s' "${OLD}" >"${WORK}/tokendir/token"
start_collector dir no
[[ "$(status_with "${OLD}")" == 200 ]] || die "baseline 3: the token was not accepted (directory mount)"
printf '%s' "${NEW}" >"${WORK}/tokendir/token.new"
mv -f "${WORK}/tokendir/token.new" "${WORK}/tokendir/token"
took="$(wait_until "${LIMIT}" new_token_accepted || true)"
refused="$(status_with "${OLD}")"
record "token replaced by atomic rename (directory mount)" \
  "MEASURED: the file lives in a mounted directory" \
  "new accepted after ${took}s; old token now HTTP ${refused}" "true" \
  "$([[ "${took}" == never ]] && echo 'NOT picked up even with a directory mount' || echo 'picked up without restart')"
RENAME_DIR_PICKED_UP="${took}"

# 4. server certificate replaced, no reload_interval.
OLD="$(openssl rand -hex 24)"
printf '%s' "${OLD}" >"${WORK}/ingest-token"
install_cert one
start_collector file no
WANT_FP="$(fingerprint_of "${WORK}/two.crt")"
before="$(served_fingerprint)"
install_cert two
took="$(wait_until 15 new_cert_served || true)"
record "server certificate replaced (no reload_interval)" \
  "MEASURED: without reload_interval the certificate is read once at start" \
  "serving the new certificate: ${took}$([[ "${took}" != never ]] && echo 's')" "true" \
  "$([[ "${took}" == never ]] && echo 'NOT reloaded: rotation needs a restart' || echo 'reloaded')"
CERT_NO_RELOAD="${took}"
[[ "${before}" == "$(fingerprint_of "${WORK}/one.crt")" ]] || log "note: baseline fingerprint did not match certificate one"

# 5. server certificate replaced, reload_interval: 2s.
install_cert one
start_collector file yes
WANT_FP="$(fingerprint_of "${WORK}/two.crt")"
[[ "$(served_fingerprint)" == "$(fingerprint_of "${WORK}/one.crt")" ]] || die "baseline 5: certificate one is not being served"
install_cert two
took="$(wait_until 30 new_cert_served || true)"
record "server certificate replaced (reload_interval: 2s)" "new certificate served within the interval, no restart" \
  "serving the new certificate: ${took}$([[ "${took}" != never ]] && echo 's')" \
  "$([[ "${took}" != never ]] && echo true || echo false)" "tls.reload_interval on both receivers"
CERT_RELOAD="${took}"
# The refreshed listener must still authenticate and accept data.
[[ "$(status_with "${OLD}")" == 200 ]] || record "post-reload ingestion" "authenticated request accepted after certificate reload" "refused" false ""

# 6. the production configuration exactly as shipped: directory-mounted token, reload_interval: 1m, nothing overridden.
OLD="$(openssl rand -hex 24)"
NEW="$(openssl rand -hex 24)"
printf '%s' "${OLD}" >"${WORK}/tokendir/token"
install_cert one
start_collector dir default
WANT_FP="$(fingerprint_of "${WORK}/two.crt")"
[[ "$(served_fingerprint)" == "$(fingerprint_of "${WORK}/one.crt")" ]] || die "baseline 6: certificate one is not being served"
install_cert two
printf '%s' "${NEW}" >"${WORK}/tokendir/token.new"
mv -f "${WORK}/tokendir/token.new" "${WORK}/tokendir/token"
took="$(wait_until 100 new_cert_served || true)"
tok="$(wait_until 30 new_token_accepted || true)"
record "production configuration as shipped (reload_interval: 1m, directory mounts)" \
  "rotated certificate served within about one minute and rotated token accepted, no restart" \
  "certificate after ${took}s; token after ${tok}s" \
  "$([[ "${took}" != never && "${tok}" != never && "${took}" -le 75 ]] && echo true || echo false)" \
  "no override files, no restart"
PROD_CERT="${took}"
PROD_TOKEN="${tok}"

ALL_OK=true
if jq -e 'select(.as_expected == false)' "${RESULTS}" >/dev/null 2>&1; then ALL_OK=false; fi
jq -s --arg image "${IMAGE}" --arg when "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --argjson ok "${ALL_OK}" \
  --arg renameFile "${RENAME_FILE_PICKED_UP}" --arg renameDir "${RENAME_DIR_PICKED_UP}" \
  --arg certNo "${CERT_NO_RELOAD}" --arg certYes "${CERT_RELOAD}" --arg prodCert "${PROD_CERT}" --arg prodTok "${PROD_TOKEN}" '
  { schema: 1, ran_at: $when, collector_image: $image,
    note: "Throwaway PKI and tokens, loopback ports, debug exporter, no AWS. Seconds are wall-clock to observe the change; \"never\" means not observed within the limit.",
    summary: { token_in_place_seconds: (.[0].observed), token_rename_file_mount_seconds: $renameFile,
               token_rename_dir_mount_seconds: $renameDir, cert_without_reload_seconds: $certNo,
               cert_with_reload_seconds: $certYes, production_config_cert_seconds: $prodCert,
               production_config_token_seconds: $prodTok, all_expectations_held: $ok },
    scenarios: . }' "${RESULTS}"
[[ "${ALL_OK}" == true ]]
