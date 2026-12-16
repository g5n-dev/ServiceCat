#!/usr/bin/env bash
# Real local speech and chat integrations. Uses synthetic speech only.
set -euo pipefail
cd "$(dirname "$0")/.."
bash scripts/verify-rust.sh
SERVICECAT_TEST_VOICE=1 SERVICECAT_TEST_OLLAMA=1 npm run verify
npm run voice:verify -- --built
npm run voice:verify -- --built --customer
