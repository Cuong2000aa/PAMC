#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PID_FILE="$PROJECT_DIR/data/pamc.pid"
LOG_FILE="$PROJECT_DIR/data/pamc.log"
PORT="${PAMC_PORT:-3000}"
HOST="${PAMC_HOST:-127.0.0.1}"
URL="http://${HOST}:${PORT}"

# Ensure PATH includes common Node.js install locations (needed when launched from Finder/.app)
export PATH="$HOME/.local/bin:/Users/it/dev-tools/node/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:$PATH"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \
    "/Users/it/dev-tools/node/bin/node" \
    "/opt/homebrew/bin/node" \
    "/usr/local/bin/node"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  return 1
}

get_running_pid() {
  if [ -f "$PID_FILE" ]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      echo "$pid"
      return 0
    fi
    rm -f "$PID_FILE"
  fi

  local port_pid
  port_pid="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
  if [ -n "$port_pid" ]; then
    echo "$port_pid"
    return 0
  fi

  return 1
}

do_start() {
  local existing_pid
  if existing_pid="$(get_running_pid)"; then
    echo "PAMC đang chạy (PID: $existing_pid) tại $URL"
    if [ "${PAMC_NO_OPEN:-}" != "1" ] && command -v open >/dev/null 2>&1; then
      open "$URL" 2>/dev/null || true
    fi
    return 0
  fi

  local node_bin
  if ! node_bin="$(find_node)"; then
    echo "Lỗi: Không tìm thấy Node.js trên máy." >&2
    exit 1
  fi

  mkdir -p "$PROJECT_DIR/data"

  if [ ! -f "$PROJECT_DIR/dist/src/index.js" ]; then
    echo "Chưa có bản build, đang chạy npm run build..."
    (cd "$PROJECT_DIR" && npm run build)
  fi

  echo "Đang khởi động PAMC Server..."
  cd "$PROJECT_DIR"
  # Double-fork daemon so Cursor/agent shell exit cannot SIGHUP the server.
  unset ANTIGRAVITY_PROJECT_ID ANTIGRAVITY_CONVERSATION_ID ANTIGRAVITY_TRAJECTORY_ID ANTIGRAVITY_SOURCE_METADATA ANTIGRAVITY_AGENT 2>/dev/null || true
  PAMC_LOCAL_AUTO_LOGIN="${PAMC_LOCAL_AUTO_LOGIN:-1}" PAMC_NODE_BIN="$node_bin" PAMC_ROOT="$PROJECT_DIR" PAMC_LOG="$LOG_FILE" PAMC_PID_FILE="$PID_FILE" \
    /usr/bin/python3 - <<'PY'
import os, sys, time
node = os.environ["PAMC_NODE_BIN"]
root = os.environ["PAMC_ROOT"]
log = os.environ["PAMC_LOG"]
pid_file = os.environ["PAMC_PID_FILE"]
if os.fork() > 0:
    time.sleep(0.4)
    sys.exit(0)
os.setsid()
if os.fork() > 0:
    sys.exit(0)
os.chdir(root)
with open(pid_file, "w", encoding="utf-8") as f:
    f.write(str(os.getpid()))
os.closerange(0, 3)
fd = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o644)
os.dup2(fd, 1)
os.dup2(fd, 2)
os.close(fd)
os.execv(node, [node, "--max-old-space-size=4096", os.path.join(root, "dist/src/index.js")])
PY
  local new_pid
  new_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [ -z "$new_pid" ] || ! kill -0 "$new_pid" 2>/dev/null; then
    new_pid="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
  fi
  if [ -z "$new_pid" ]; then
    nohup "$node_bin" --max-old-space-size=4096 "$PROJECT_DIR/dist/src/index.js" >> "$LOG_FILE" 2>&1 &
    new_pid=$!
    disown "$new_pid" 2>/dev/null || true
  fi
  echo "$new_pid" > "$PID_FILE"

  # Chờ server sẵn sàng tối đa 10 giây
  local i=0
  while [ $i -lt 20 ]; do
    if curl -sf "${URL}/api/health" >/dev/null 2>&1 || curl -sf "${URL}/" >/dev/null 2>&1; then
      echo "✓ PAMC đã khởi động thành công (PID: $new_pid) tại $URL"
      if [ "${PAMC_NO_OPEN:-}" != "1" ] && command -v open >/dev/null 2>&1; then
        open "$URL" 2>/dev/null || true
      fi
      return 0
    fi
    sleep 0.5
    i=$((i + 1))
    # refresh pid if listen appeared late
    if [ -z "$new_pid" ] || ! kill -0 "$new_pid" 2>/dev/null; then
      new_pid="$(lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -n 1 || true)"
      [ -n "$new_pid" ] && echo "$new_pid" > "$PID_FILE"
    fi
  done

  echo "✓ PAMC đã khởi chạy (PID: ${new_pid:-unknown}). Log: $LOG_FILE"
  if [ "${PAMC_NO_OPEN:-}" != "1" ] && command -v open >/dev/null 2>&1; then
    open "$URL" 2>/dev/null || true
  fi
}

do_stop() {
  local pid
  if ! pid="$(get_running_pid)"; then
    echo "PAMC hiện đang tắt."
    rm -f "$PID_FILE"
    return 0
  fi

  echo "Đang tắt PAMC Server (PID: $pid)..."
  kill -TERM "$pid" 2>/dev/null || true

  local i=0
  while [ $i -lt 10 ]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      rm -f "$PID_FILE"
      echo "✓ Đã tắt PAMC Server an toàn."
      return 0
    fi
    sleep 0.5
    i=$((i + 1))
  done

  kill -KILL "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  echo "✓ Đã tắt PAMC Server."
}

do_status() {
  local pid
  if pid="$(get_running_pid)"; then
    echo "RUNNING (PID: $pid, URL: $URL)"
    return 0
  else
    echo "STOPPED"
    return 1
  fi
}

do_toggle() {
  if get_running_pid >/dev/null 2>&1; then
    do_stop
  else
    do_start
  fi
}

case "${1:-toggle}" in
  start)  do_start ;;
  stop)   do_stop ;;
  toggle) do_toggle ;;
  status) do_status ;;
  *)
    echo "Usage: $0 {start|stop|toggle|status}" >&2
    exit 1
    ;;
esac
