#!/usr/bin/env bash
# Restart PAMC if port dies — never kill -9 a live listener.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
LOG="$ROOT/data/pamc.log"
PIDF="$ROOT/data/pamc.pid"
NODE=/Users/it/dev-tools/node/bin/node
export PATH="/Users/it/dev-tools/node/bin:$PATH"
export PAMC_ZOMBIE_NO_PULSE_MS="${PAMC_ZOMBIE_NO_PULSE_MS:-120000}"
while true; do
  if lsof -tiTCP:3000 -sTCP:LISTEN >/dev/null 2>&1; then
    sleep 5
    continue
  fi
  echo "[$(date -Iseconds)] soft-supervise: port down → start" >> "$LOG"
  nohup "$NODE" --max-old-space-size=4096 "$ROOT/dist/src/index.js" >> "$LOG" 2>&1 &
  echo $! > "$PIDF"
  disown $! 2>/dev/null || true
  sleep 4
done
