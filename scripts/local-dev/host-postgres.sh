#!/usr/bin/env bash
# Explicit opt-in host prerequisite, never called by local-setup or dev.
set -euo pipefail
umask 077
# An empty XDG_STATE_HOME is unset, exactly as in the runner. Overrides must be absolute.
state_home="${XDG_STATE_HOME:-}"
if [ -z "$state_home" ]; then
  [ -n "${HOME:-}" ] && [ "${HOME#/}" != "$HOME" ] || { echo 'HOME must be an absolute path.' >&2; exit 2; }
  state_home="$HOME/.local/state"
fi
[ "${state_home#/}" != "$state_home" ] || { echo 'XDG_STATE_HOME must be an absolute path.' >&2; exit 2; }
# Canonicalize aliases and trailing slashes before applying the same socket constraints as the
# runner. Creating only the XDG base is safe here; unsupported paths are rejected before initdb.
mkdir -p -- "$state_home"
# The sentinel keeps trailing newlines in the name; it is printed only if pwd succeeds.
state_home=$(cd -- "$state_home" && pwd -P && printf '.')
state_home="${state_home%.}"
state_home="${state_home%$'\n'}"
case "$state_home" in
  /?*) ;;
  *) echo "Could not resolve the PostgreSQL state directory" >&2; exit 2 ;;
esac
base="$state_home/forumkit/postgres"
# The socket directory is written into postgresql.conf, passed to libpq and accepted by the runner.
# All three agree on one conservative character set and Unix socket path length, checked before
# anything is created.
case "$base/socket" in
  *[!A-Za-z0-9._+/-]*|*//*|*/./*|*/../*)
    echo 'Unsupported PostgreSQL socket path: use letters, digits and . _ + - / only (no spaces or quotes); set XDG_STATE_HOME elsewhere.' >&2
    exit 2 ;;
esac
[ "${#base}" -le 85 ] || { echo 'PostgreSQL socket path is too long for a Unix socket; set a shorter XDG_STATE_HOME.' >&2; exit 2; }
command -v initdb >/dev/null || { echo 'Install PostgreSQL 17 tools explicitly; see local-development.md.' >&2; exit 2; }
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
