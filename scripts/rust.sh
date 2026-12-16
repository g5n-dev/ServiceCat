#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../voice"
if [[ "$(uname)" = "Darwin" ]]; then
 export SDKROOT="$(xcrun --sdk macosx --show-sdk-path)"
 export CXXFLAGS="-isystem $SDKROOT/usr/include/c++/v1 ${CXXFLAGS:-}"
fi
exec cargo "$@"
