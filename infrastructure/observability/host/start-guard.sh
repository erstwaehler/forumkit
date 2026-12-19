#!/usr/bin/env bash
# Refuse to start the stack while the environment's desired mode is `dead`, or when it cannot be read
# (fail closed). The exception for a cloud-authorized rollback is expressed by the controller writing the
# previous mode first; this script never overrides the mode itself.
set -euo pipefail
: "${O11Y_ENV:?}" "${O11Y_CONTROL_BUCKET:?bootstrap bucket holding environment-control/<env>.json}"
tmp="$(mktemp)"; trap 'rm -f "$tmp"' EXIT
if ! aws s3api get-object --region eu-central-1 --bucket "$O11Y_CONTROL_BUCKET" \
     --key "environment-control/${O11Y_ENV}.json" "$tmp" >/dev/null 2>&1; then
  echo "start-guard: cannot read desired mode; refusing to start" >&2; exit 3
fi
mode="$(jq -r '.desired_mode // empty' "$tmp")"
case "$mode" in
  slim|live) exit 0 ;;
  dead) echo "start-guard: desired mode is dead; refusing to start" >&2; exit 3 ;;
  *) echo "start-guard: unknown desired mode; refusing to start" >&2; exit 3 ;;
esac
