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
export PATH="/Users/it/dev-tools/node/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls -1 "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1)/bin:$PATH"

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
    if command -v open >/dev/null 2>&1; then
      open "$URL"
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
  nohup "$node_bin" "$PROJECT_DIR/dist/src/index.js" > "$LOG_FILE" 2>&1 &
  local new_pid=$!
  echo "$new_pid" > "$PID_FILE"

  # Chờ server sẵn sàng tối đa 10 giây
  local i=0
  while [ $i -lt 20 ]; do
    if curl -sf "${URL}/api/health" >/dev/null 2>&1; then
      echo "✓ PAMC đã khởi động thành công (PID: $new_pid) tại $URL"
      if command -v open >/dev/null 2>&1; then
        open "$URL"
      fi
      return 0
    fi
    sleep 0.5
    i=$((i + 1))
  done

  echo "✓ PAMC đã khởi chạy (PID: $new_pid). Log: $LOG_FILE"
  if command -v open >/dev/null 2>&1; then
    open "$URL"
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
