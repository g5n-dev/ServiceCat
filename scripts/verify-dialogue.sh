#!/usr/bin/env bash
# The server and the benchmark both use disposable local workspaces.
set -euo pipefail
cd "$(dirname "$0")/.."

npm run verify:architecture
npm run build
node --import tsx --test --test-concurrency=4 \
  tests/{dialogue-timeline,schedule-evidence,intent-schedule,intent-order,task-commit,streaming-tokens,guest-realtime,knowledge-layout,intent-flow,intent-dsl-contract,turn-resume,intent-replay-integrity,intent-queued-withdrawal}.test.ts
npm run e2e -- --output=test-results/dialogue \
  tests/{intent-dials,intent-schedule,intent-priority,dialogue-replay,voice-intent-view,knowledge-nebula,ontology-motion,particle-fields,guest-voice-modes,workbench}.spec.ts \
  tests/{intent-reply-policy,flow-traces,flow-studio-delete}.spec.ts \
  tests/{live-motion,feedback-motion,streaming-tokens,turn-ops,session-continuity,intent-approval-return,intent-withdrawal-navigation,session-apm-return,workspace-lazy}.spec.ts
node --import tsx scripts/demo-dialogue.ts --play --check
node --import tsx scripts/demo-dialogue.ts --nested --play --check
npm run bench:dialogue
npm run bench:dialogue -- --motion
npm run bench:dialogue -- --nested
npm run bench:dialogue -- --nested --motion
