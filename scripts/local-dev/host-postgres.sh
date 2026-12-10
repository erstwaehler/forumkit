#!/usr/bin/env bash
# Explicit opt-in host prerequisite, never called by local-setup or dev.
set -euo pipefail
umask 077
command -v initdb >/dev/null || { echo 'Install PostgreSQL 17 tools explicitly; see local-development.md.' >&2; exit 2; }
base="${XDG_STATE_HOME:-$HOME/.local/state}/forumkit/postgres"
mkdir -p "$base/socket"
chmod 700 "$base" "$base/socket"
case "${1:-}" in
  init)
    test ! -e "$base/data" || { echo 'Host cluster already exists; use start.' >&2; exit 2; }
    # Peer authentication on the owner-only socket; password-only TCP for app roles.
    initdb -D "$base/data" --username "$(id -un)" --auth-local=peer --auth-host=scram-sha-256
    cat >> "$base/data/postgresql.conf" <<CONFIG
listen_addresses = '127.0.0.1'
port = 55432
unix_socket_directories = '$base/socket'
unix_socket_permissions = 0700
password_encryption = 'scram-sha-256'
log_statement = 'none'
log_min_error_statement = 'panic'
CONFIG
    ;;
  start)
    pg_ctl -D "$base/data" status >/dev/null 2>&1 || pg_ctl -D "$base/data" -l "$base/server.log" -w -t 30 start
    ;;
  status) pg_ctl -D "$base/data" status ;;
  *) echo 'Usage: host-postgres.sh init|start|status. The runner never stops the shared host server.' >&2; exit 2 ;;
esac
