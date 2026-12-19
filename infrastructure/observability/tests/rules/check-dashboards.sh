#!/usr/bin/env bash
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
grafana_url=${GRAFANA_URL:-http://127.0.0.1:23000}
prometheus_url=${PROMETHEUS_URL:-http://127.0.0.1:29090}
grafana_container=${GRAFANA_CONTAINER:-forumkit-o11y-dev-grafana-1}

die() {
  printf '%s\n' "$*" >&2
  exit 1
}

for url in "$grafana_url" "$prometheus_url"; do
  [[ $url =~ ^http://(127\.0\.0\.1|\[::1\]):[0-9]{1,5}$ ]] ||
    die 'Refusing endpoint. Use a literal loopback HTTP address and port.'
done

shopt -s nullglob
dashboards=("$root"/config/grafana/dashboards/*.json)
(("${#dashboards[@]}" >= 3)) || die 'Expected at least three dashboard files.'
for dashboard in "${dashboards[@]}"; do
  jq -e '(.uid | type == "string" and length > 0) and (.panels | type == "array")' \
    "$dashboard" >/dev/null || die "Invalid dashboard JSON in ${dashboard##*/}"
done
printf 'Dashboard JSON passed (%s files)\n' "${#dashboards[@]}"

password_file=${GRAFANA_PASSWORD_FILE:-${O11Y_DATA_DIR:+$O11Y_DATA_DIR/secrets/grafana-admin-password}}
[[ -n $password_file && -r $password_file ]] ||
  die 'Set GRAFANA_PASSWORD_FILE or O11Y_DATA_DIR to the local Grafana secret location.'
password=$(<"$password_file")
[[ -n $password ]] || die 'Grafana password file is empty.'

# Ignore curlrc and proxies. Keep the authorization header out of process arguments.
curl_local=(curl -q --silent --show-error --noproxy '*' --proto '=http' --max-time 35)
response=$(mktemp)
trap 'rm -f -- "$response"' EXIT

auth=$(printf 'forumkit-admin:%s' "$password" | base64 -w0)
unset password
status=$(printf 'Authorization: Basic %s\n' "$auth" |
  "${curl_local[@]}" --header @- --output "$response" --write-out '%{http_code}' \
    "$grafana_url/api/search?type=dash-db") || die 'Grafana search request failed.'
unset auth
[[ $status == 200 ]] || die "Grafana search returned HTTP $status."

for dashboard in "${dashboards[@]}"; do
  uid=$(jq -er '.uid' "$dashboard")
  jq -e --arg uid "$uid" 'any(.[]; .uid == $uid and .type == "dash-db")' "$response" >/dev/null ||
    die "Grafana search did not return $uid. Allow up to 60 seconds for provisioning."
done
printf 'Grafana search returned each dashboard\n'

podman logs -- "$grafana_container" >"$response" 2>&1 || die 'Could not read Grafana container logs.'
jq -Rs -e '
  split("\n")
  | map(try fromjson catch null)
  | all(.[]; (((.logger? // "") | startswith("provisioning")) | not) or
    ((.level? // "") | test("^(error|fatal|critical)$"; "i") | not))
' "$response" >/dev/null || die 'Grafana logged a provisioning error.'
printf 'Grafana reported no provisioning errors\n'

failures=0
queries=0
end=$(date +%s)
for dashboard in "${dashboards[@]}"; do
  targets=$(jq -cr '
    .panels[] as $panel
    | $panel.targets[]?
    | select((.datasource.uid // $panel.datasource.uid) == "forumkit-prometheus")
    | {title: $panel.title, refId, expr, instant}
  ' "$dashboard")
  while IFS= read -r target; do
    [[ -n $target ]] || continue
    queries=$((queries + 1))
    label="${dashboard##*/} / $(jq -r '.title + " [" + .refId + "]"' <<<"$target")"
    expr=$(jq -er '.expr | strings | select(length > 0)' <<<"$target") ||
      die "Missing Prometheus query in $label"
    endpoint=query
    params=(--data-urlencode "time=$end")
    if [[ $(jq -r '.instant' <<<"$target") != true ]]; then
      endpoint=query_range
      params=(--data-urlencode "start=$((end - 300))" --data-urlencode "end=$end" --data-urlencode 'step=15')
    fi
    if ! status=$("${curl_local[@]}" --get --data-urlencode "query=$expr" "${params[@]}" \
      --output "$response" --write-out '%{http_code}' "$prometheus_url/api/v1/$endpoint"); then
      printf '%s: Prometheus request failed\n' "$label" >&2
      failures=$((failures + 1))
    elif [[ $status != 200 ]] || ! jq -e '.status == "success"' "$response" >/dev/null; then
      api_status=$(jq -r '.status // "unknown"' "$response" 2>/dev/null) || api_status=unknown
      printf '%s: Prometheus HTTP %s, API status %s\n' "$label" "$status" "$api_status" >&2
      failures=$((failures + 1))
    fi
  done <<<"$targets"
done
((queries > 0 && failures == 0)) || die "Prometheus checks failed ($failures of $queries queries)."
printf 'Prometheus accepted %s dashboard queries\n' "$queries"
