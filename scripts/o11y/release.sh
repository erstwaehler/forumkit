#!/usr/bin/env bash
# Builds the observability release artifact FK-003A's host launch asset downloads (user-data.sh.tpl):
#
#   forumkit-o11y-<git-sha>-<arch>.tar.gz   (+ .sha256 containing the digest A passes as __RELEASE_SHA256__)
#     bin/o11y               compiled lifecycle CLI        (no Bun or Node.js needed on the host)
#     bin/o11y-controller    compiled controller for FK-003A (inspect | freeze | verify-manifest)
#     infrastructure/observability/{compose,config,host,versions.env}
#     SHA256SUMS             every file in the tree
#
# The executables are `bun build --compile` outputs for linux x64 and/or arm64 (Graviton), so no runtime is
# installed on the host. The tarball is reproducible for a given commit and Bun version: sorted names, fixed
# mtime, numeric owner 0. Nothing is uploaded; the output goes to a local directory.
#
# usage: scripts/o11y/release.sh [--arch x64|arm64|both] [--out <dir>]
set -euo pipefail
ROOT="$(cd "$(dirname "$(readlink -f "$0")")/../.." && pwd)"
ARCH="x64"; OUT="${ROOT}/dist/o11y"
while [ $# -gt 0 ]; do
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
case "$ARCH" in x64|arm64|both) ;; *) echo "--arch must be x64, arm64 or both" >&2; exit 2 ;; esac

if [ -n "$(git -C "$ROOT" status --porcelain -- scripts/o11y infrastructure/observability 2>/dev/null)" ]; then
  echo "warning: uncommitted changes in the release inputs; the artifact is not reproducible from a commit" >&2
  DIRTY=-dirty
else DIRTY=""; fi
SHA="$(git -C "$ROOT" rev-parse --short=12 HEAD)${DIRTY}"
mkdir -p "$OUT"

build_one() {
  local arch="$1" target stage name
  case "$arch" in x64) target=bun-linux-x64 ;; arm64) target=bun-linux-arm64 ;; esac
  name="forumkit-o11y-${SHA}-${arch}"
  stage="$(mktemp -d)"
  mkdir -p "$stage/bin" "$stage/infrastructure"
  ( cd "$ROOT" \
    && bun build --compile --target="$target" scripts/o11y/src/cli.ts --outfile "$stage/bin/o11y" >&2 \
    && bun build --compile --target="$target" scripts/o11y/src/controller-cli.ts --outfile "$stage/bin/o11y-controller" >&2 )
  # The runtime tree. Never local data, secrets, or test material.
  tar -C "$ROOT/infrastructure" --exclude='observability/.data' --exclude='observability/tests' --exclude='observability/fixtures' \
      --exclude='observability/pending' -cf - observability | tar -C "$stage/infrastructure" -xf -
  ( cd "$stage" && find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS )
  ( cd "$stage" && tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -czf "$OUT/${name}.tar.gz" . )
  ( cd "$OUT" && sha256sum "${name}.tar.gz" | awk '{print $1}' > "${name}.tar.gz.sha256" )
  rm -rf "$stage"
  echo "$OUT/${name}.tar.gz  sha256=$(cat "$OUT/${name}.tar.gz.sha256")"
}

if [ "$ARCH" = both ]; then build_one x64; build_one arm64; else build_one "$ARCH"; fi
