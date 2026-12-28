#!/usr/bin/env bash
# ml_composition token counters must use saturating_add (PR #130 review: unchecked u32 + broke invariants).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGETS=(
  "$ROOT/apps/router/src/auto/ml_composition/layer2.rs"
  "$ROOT/apps/router/src/auto/ml_composition/session.rs"
)
PATTERN='self\.[a-z_]*(tokens|_count|failures_|turns_|cache_hit|step_count)[[:space:]]*\+='
for f in "${TARGETS[@]}"; do
  if grep -En "$PATTERN" "$f"; then
    echo "error: use saturating_add for u32 token/counter updates in $(basename "$f")"
    exit 1
  fi
done