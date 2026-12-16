#!/bin/bash
# Launch the interactive assistant from Finder, regardless of the current directory.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.npm-global/bin"
exec /bin/bash sdk/servicecat-assistant/start.sh
