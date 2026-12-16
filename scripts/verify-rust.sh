#!/usr/bin/env bash
# Keep the CPU path covered even on Apple Silicon. Production uses the
# final build, which also drives the Rust WebSocket integration tests.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/rust.sh fmt --all -- --check
verify_rust_target() {
  local label="$1"
  shift
  echo "Rust release ($label)"
  bash scripts/rust.sh clippy --locked --release --all-targets "$@" -- -D warnings
  bash scripts/rust.sh test --locked --release "$@" -- --include-ignored --nocapture
}
verify_rust_target CPU
if [[ "$(uname)" = Darwin && "$(uname -m)" = arm64 ]]; then
  verify_rust_target Metal --features metal
fi
