#!/usr/bin/env bash
# Runs the S3-adapter integration tests (scripts/o11y/test/s3.integration.test.ts) against a LOCAL S3-compatible
# service (moto) bound to loopback. No AWS account, credentials or network access to AWS is used or needed.
#
# Requirements: bun, the aws CLI (client only), python3 with venv, and network access to PyPI the first time to
# install the pinned moto into a cache venv. Override the venv with O11Y_MOTO_VENV.
set -euo pipefail

MOTO_VERSION="5.2.7"
VENV="${O11Y_MOTO_VENV:-${XDG_CACHE_HOME:-$HOME/.cache}/forumkit-o11y/moto-${MOTO_VERSION}}"
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)"

if [ ! -x "$VENV/bin/moto_server" ]; then
  echo "installing moto==${MOTO_VERSION} into ${VENV}" >&2
  python3 -m venv "$VENV"
  "$VENV/bin/pip" install --quiet "moto[server]==${MOTO_VERSION}"
fi

PORT="$(python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')"
LOG="$(mktemp)"
"$VENV/bin/moto_server" -H 127.0.0.1 -p "$PORT" >"$LOG" 2>&1 &
MOTO_PID=$!
cleanup() { kill "$MOTO_PID" 2>/dev/null || true; wait "$MOTO_PID" 2>/dev/null || true; rm -f "$LOG"; }
trap cleanup EXIT

for _ in $(seq 1 50); do
  if curl -fsS "http://127.0.0.1:${PORT}/moto-api/" >/dev/null 2>&1; then break; fi
  sleep 0.2
done

export O11Y_S3_TEST_ENDPOINT="http://127.0.0.1:${PORT}"
cd "$ROOT"
bun test scripts/o11y/test/s3.integration.test.ts "$@"
