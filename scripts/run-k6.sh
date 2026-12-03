#!/usr/bin/env sh
set -eu

if command -v k6 >/dev/null 2>&1; then
  exec k6 run tests/load/smoke.js
fi

if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  exec docker run --rm --network host \
    -e "K6_BASE_URL=$K6_BASE_URL" \
    -e "K6_AUTHORIZED_TARGET=${K6_AUTHORIZED_TARGET:-false}" \
    -v "$PWD/tests/load/smoke.js:/work/smoke.js:ro" \
    -w /work grafana/k6:1.8.3 run /work/smoke.js
fi

if command -v podman >/dev/null 2>&1 && podman info >/dev/null 2>&1; then
  exec podman run --rm --network host \
    -e "K6_BASE_URL=$K6_BASE_URL" \
    -e "K6_AUTHORIZED_TARGET=${K6_AUTHORIZED_TARGET:-false}" \
    -v "$PWD/tests/load/smoke.js:/work/smoke.js:ro,Z" \
    -w /work grafana/k6:1.8.3 run /work/smoke.js
fi

echo 'Install k6 or run Docker/Podman to use the pinned grafana/k6:1.8.3 image.' >&2
exit 127
