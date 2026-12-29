#!/usr/bin/env bash
# Run the same isolated, serial workloads locally and in CI. The fixed reference
# prevents small regressions from disappearing into a moving baseline.
set -euo pipefail
cd "$(dirname "$0")/.."
export PW_CHANNEL="${PW_CHANNEL:-chromium}"
base=299adafb926845f8b7ed97fad8984610cd68f37d
mkdir -p artifacts
out=$(mktemp -d "$PWD/artifacts/iteration.XXXXXXXX")
echo "Iteration report: $out"
printf 'base=%s\nhead=%s\nnode=%s\n' "$base" "$(git rev-parse HEAD)" "$(node -v)" > "$out/environment.txt"
git status --porcelain >> "$out/environment.txt"
npm run --silent docs:check
npm run --silent verify:architecture | tee "$out/architecture.json"
npm run build

# Build only trusted repository code. Never fall back to comparing dist to itself.
reference=$(mktemp -d)
trap 'rm -rf -- "$reference"' EXIT
git archive "$base" | tar -x -C "$reference"
# A branch can add dependencies without changing the pinned comparison targets.
# Always use the target's lock when it differs from this checkout.
install_reference() {
  local target="$1"
  if cmp -s package-lock.json "$target/package-lock.json"; then
    ln -s "$PWD/node_modules" "$target/node_modules"
  else
    (cd "$target" && npm ci --ignore-scripts --no-audit --no-fund --prefer-offline)
  fi
}
install_reference "$reference"
(cd "$reference" && node_modules/.bin/vite build --logLevel error)

failed=0
measure() {
  local name=$1
  shift
  echo "Running $name"
  if ! "$@" > "$out/$name.json"; then
    echo "Failed: $name" >&2
    failed=1
  fi
}
# Keep preemption and vector measurements on the same reviewed baseline.
lane_base=da74ea9331c49aa187b13937f4a9f24964d5ffac
lane_reference="$reference/lane-reference"
mkdir "$lane_reference"
git archive "$lane_base" | tar -x -C "$lane_reference"
install_reference "$lane_reference"
measure voice-preemption node --import tsx scripts/bench-voice-preemption.ts "$lane_reference"
measure realtime-fragments node --import tsx scripts/bench-realtime-fragments.ts
measure vector-index node --expose-gc --import tsx scripts/bench-vector-index.ts "$lane_reference"
measure voice-engines node --import tsx scripts/bench-voice-engines.ts
measure realtime node --import tsx scripts/bench-realtime-delivery.ts "$reference"
measure media node --import tsx scripts/bench-media-flow.ts --full-start --runs 3
measure media-blocked node --import tsx scripts/bench-media-flow.ts --full-start --runs 3 --scenario sustained --onset-delay-ms 80
measure tools node --expose-gc --import tsx scripts/bench-tool-payloads.ts
measure agent-reads node --import tsx scripts/bench-agent-reads.ts
measure customer-context node --import tsx scripts/bench-customer-context.ts
measure customer-evidence node --import tsx scripts/bench-customer-evidence.ts
measure knowledge-rag node --import tsx scripts/bench-knowledge-rag.ts
measure turn-protection node --import tsx scripts/bench-turn-protection.mjs
measure scoped-sse node --import tsx scripts/bench-scoped-sse.mjs 6f8336048758f94a4771d6a4f9256815da6f81c7 WORKTREE
measure clarification node --import tsx scripts/bench-clarification.ts "$reference"
measure ontology node scripts/bench-ontology.mjs
measure dialogue node --import tsx scripts/bench-dialogue.ts
measure dialogue-motion node --import tsx scripts/bench-dialogue.ts --motion
measure dialogue-nested node --import tsx scripts/bench-dialogue.ts --nested
measure dialogue-nested-motion node --import tsx scripts/bench-dialogue.ts --nested --motion
measure interactions node --import tsx scripts/bench-interactions.ts "$reference/dist" 4
measure live node --import tsx scripts/bench-live-ui.ts --baseline-dist "$reference/dist" --runs 3
node scripts/check-iteration.mjs "$out" || failed=1

# Functional tests run after measurements, never concurrently with the timers.
node --import tsx --test --test-concurrency=3 tests/*.test.ts | tee "$out/tests.txt" || failed=1
node --import tsx scripts/demo-dialogue.ts --nested --play --check | tee "$out/priority-change.txt" || failed=1
npm run e2e -- tests/{doc-diagrams,agent-assistance,knowledge-semantic,knowledge-rag,knowledge-answer,turn-orchestration,clarification-control,topic,topic-variants,ui-topic-chain,turn-clarification,turn-routing,voice-ui,voice-order,voice-overlap,voice-backchannel,voice-recovery,voice-replay,guest-voice-modes,prompt-studio,workspace-motion,ontology-motion,knowledge-nebula,dialogue-replay,intent-dials,intent-schedule,intent-priority,voice-intent-view,live-motion,feedback-motion,cat-mark,workbench,desk-continuity,range-input,workspace-efficiency,training-controls,training-links,ux-shell,workspace-lazy,streaming-tokens,copilot,dashboard,token-usage,workspace-menu,navigation,session-continuity,interaction-history-recovery,sim-ui,rule-cases,ontology,preferences,training,turn-ops,studio-navigation,directory-setup,performance,evidence-ontology,knowledge-hit-links,session-compare,session-tree,session-tree-edges,session-branches,turn-branches,turn-review,turn-tree,task-review,training-suggestions,tts-player,tts-review}.spec.ts | tee "$out/browser.txt" || failed=1
echo "Iteration report: $out"
exit "$failed"
