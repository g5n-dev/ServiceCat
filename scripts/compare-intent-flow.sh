#!/usr/bin/env bash
# Hold the runtime, fixtures, dependencies and benchmark constant. Only the
# graph and planning modules differ. Use a trusted local baseline revision.
set -euo pipefail
cd "$(dirname "$0")/.."
revision=$(git rev-parse --verify --end-of-options "${1:-4203879}^{commit}")
work=$(mktemp -d "${TMPDIR:-/tmp}/sc-intent-compare.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
for variant in baseline revised; do
  root="$work/$variant"
  mkdir -p "$root"/{scripts,server}
  cp ./*.ts package.json "$root/"
  cp server/*.ts "$root/server/"
  cp scripts/bench-intent-flow.ts "$root/scripts/"
  ln -s "$PWD/node_modules" "$root/node_modules"
done
for file in server/intent.ts server/intentPlan.ts flowRules.ts; do
  git show "$revision:$file" > "$work/baseline/$file"
done
for variant in baseline revised revised baseline; do
  (cd "$work/$variant" && node --import tsx scripts/bench-intent-flow.ts) |
    sed "s/^{/{\"variant\":\"$variant\",/"
done
