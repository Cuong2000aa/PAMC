#!/usr/bin/env bash
# Long-running PAMC daemon — used by LaunchAgent / keepalive
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT="${PAMC_ROOT:-$(cd "$SCRIPT_DIR/.." && pwd)}"
cd "$ROOT" || exit 1
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
export PAMC_ADMIN_TOKEN="${PAMC_ADMIN_TOKEN:-pamc_sec_local_dev_reset_token_001}"
export PAMC_ZOMBIE_NO_PULSE_MS="${PAMC_ZOMBIE_NO_PULSE_MS:-60000}"
export PAMC_PULSE_SILENT_MS="${PAMC_PULSE_SILENT_MS:-90000}"
LOG="$ROOT/data/pamc.log"
PIDF="$ROOT/data/pamc.pid"
NODE="${NODE_BIN:-$(command -v node || echo /Users/it/dev-tools/node/bin/node)}"
mkdir -p "$ROOT/data"

echo "[$(date '+%Y-%m-%dT%H:%M:%S%z')] daemon: start" >> "$LOG"

# Clear stale listeners
for p in $(lsof -t -iTCP:3000 -sTCP:LISTEN 2>/dev/null); do
  kill -TERM "$p" 2>/dev/null || true
done
sleep 1
for p in $(lsof -t -iTCP:3000 -sTCP:LISTEN 2>/dev/null); do
  kill -9 "$p" 2>/dev/null || true
done

# Run in foreground so launchd KeepAlive works
echo $$ > "$PIDF"
exec "$NODE" --max-old-space-size=4096 "$ROOT/dist/src/index.js" >> "$LOG" 2>&1
