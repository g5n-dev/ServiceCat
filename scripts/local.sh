#!/usr/bin/env bash
# Start only the processes this script owns. Existing configuration remains unchanged.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT="${PORT:-4318}"
VOICE_PORT="${SERVICECAT_VOICE_PORT:-4321}"
voice_pid=
studio_pid=
cleanup() {
 if [[ -n "$studio_pid" ]]; then kill -TERM "$studio_pid" 2>/dev/null || true; fi
 if [[ -n "$voice_pid" ]]; then kill -TERM "$voice_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
if [[ ! -d node_modules ]]; then npm ci; fi
npm run build
voice_ready() {
  curl --noproxy '*' --silent --fail --max-time 2 "http://127.0.0.1:$VOICE_PORT/health" >/dev/null
}
voice_supports_profiles() {
  # Probe the POST-only route without sending a recording. Older builds
  # also answer /health but return 404 instead of 405 on this path.
  local code
  code="$(curl --noproxy '*' --silent --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$VOICE_PORT/v1/audio/analyze")" || return 1
  [[ "$code" == 405 ]] || return 1
  # Older gates reject noiseMultiplier and noiseCeiling on a live socket.
  curl --noproxy '*' --silent --fail --head --max-time 2 "http://127.0.0.1:$VOICE_PORT/health" |
    grep -Ei '^x-servicecat-gate: 2[[:space:]]*$' >/dev/null
}
if voice_ready && ! voice_supports_profiles; then
  existing="$VOICE_PORT"
  VOICE_PORT="$(node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close() })')"
  echo "端口 ${existing} 的语音服务不支持当前录音分析或自适应打断协议。本次工作台使用独立语音进程 ${VOICE_PORT}，保留原服务和模型配置。"
fi
if ! voice_ready; then
  npm run voice:prepare
  if [[ "$(uname)" = Darwin && "$(uname -m)" = arm64 ]]; then
    bash scripts/rust.sh build --locked --release --features metal
  else
    bash scripts/rust.sh build --locked --release
  fi
  voice/target/release/servicecat-voice "${SERVICECAT_DATA:-.data}/models/ggml-base.bin" "$VOICE_PORT" &
  voice_pid=$!
  for n in {1..200}; do
    kill -0 "$voice_pid" 2>/dev/null || exit 1
    if voice_ready; then break; fi
    sleep .2
  done
  kill -0 "$voice_pid" 2>/dev/null || exit 1
  voice_ready
fi
voice_supports_profiles || { echo '当前语音服务不支持录音分析或自适应打断，请检查服务版本。' >&2; exit 1; }
fresh=0
if [[ ! -f "${SERVICECAT_DATA:-.data}/studio.sqlite" ]]; then fresh=1; fi
# Use the transient port only for the Studio runtime. Never persist a
# short-lived endpoint as a tenant's ASR or TTS model URL.
SERVICECAT_VOICE_PORT="$VOICE_PORT" node --import tsx server/index.ts &
studio_pid=$!
if [[ $fresh = 1 ]]; then
  for n in {1..80}; do
    kill -0 "$studio_pid" 2>/dev/null || exit 1
    if curl --silent --fail --max-time 1 "http://127.0.0.1:$PORT/api/health" >/dev/null; then break; fi
    sleep .2
  done
  if [[ -f "${SERVICECAT_DATA:-.data}/admin-password" ]]; then
    npm run voice:configure || echo '请在模型接入页配置语音服务。'
  fi
fi
wait "$studio_pid"
