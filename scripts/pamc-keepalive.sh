#!/usr/bin/env bash
# Soft keepalive — NEVER kill -9 a live listener (false curl timeout was SIGKILL-ing Code/Verify).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
export PATH="/Users/it/dev-tools/node/bin:$PATH"
export PAMC_ZOMBIE_NO_PULSE_MS="${PAMC_ZOMBIE_NO_PULSE_MS:-60000}"
export PAMC_PULSE_SILENT_MS="${PAMC_PULSE_SILENT_MS:-90000}"
LOG="$ROOT/data/pamc.log"
PIDF="$ROOT/data/pamc.pid"
NODE=/Users/it/dev-tools/node/bin/node
URL="http://127.0.0.1:3000"

is_listening() {
  lsof -tiTCP:3000 -sTCP:LISTEN >/dev/null 2>&1
}

while true; do
  if is_listening; then
    # Port up = treat as alive even if / briefly slow (dart analyze / agent spawn).
    sleep 8
    continue
  fi

  # No listener — start fresh (do not kill -9 anything)
  echo "[$(date -Iseconds)] keepalive: port 3000 down — starting PAMC" >> "$LOG"
  nohup "$NODE" --max-old-space-size=4096 "$ROOT/dist/src/index.js" >> "$LOG" 2>&1 &
  echo $! > "$PIDF"
  disown $! 2>/dev/null || true
  sleep 5
done
