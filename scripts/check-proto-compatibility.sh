#!/usr/bin/env bash
set -euo pipefail

baseline_branch="${PROTO_BASELINE_BRANCH:-main}"
if ! git show-ref --verify --quiet "refs/heads/${baseline_branch}"; then
  echo "Protobuf compatibility baseline branch '${baseline_branch}' is missing." >&2
  exit 1
fi

if ! git ls-tree -r --name-only "$baseline_branch" -- proto | rg -q '\.proto$'; then
  echo "No Protobuf contracts exist on '${baseline_branch}'; there is no prior API to break."
  exit 0
fi

buf breaking --against ".git#branch=${baseline_branch}"
