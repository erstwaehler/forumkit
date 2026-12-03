#!/usr/bin/env bash
set -euo pipefail

compose() {
  scripts/compose.sh -f infrastructure/compose/compose.yml --profile core "$@"
}

ready=false
for attempt in $(seq 1 60); do
  if compose exec -T postgres pg_isready -h 127.0.0.1 -U forumkit_admin -d postgres >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]]; then
  echo 'PostgreSQL did not become ready for privilege initialization.' >&2
  exit 1
fi

compose exec -T postgres psql -v ON_ERROR_STOP=1 -U forumkit_admin -d postgres \
  -c 'REVOKE ALL ON DATABASE forumkit_core FROM PUBLIC; REVOKE ALL ON DATABASE forumkit_identity FROM PUBLIC;'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U forumkit_admin -d forumkit_core \
  -c 'REVOKE ALL ON SCHEMA public FROM PUBLIC; REVOKE ALL ON SCHEMA core FROM PUBLIC;'
compose exec -T postgres psql -v ON_ERROR_STOP=1 -U forumkit_admin -d forumkit_identity \
  -c 'REVOKE ALL ON SCHEMA public FROM PUBLIC; REVOKE ALL ON SCHEMA identity FROM PUBLIC;'
