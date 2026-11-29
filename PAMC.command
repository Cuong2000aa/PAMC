#!/usr/bin/env bash
# Double-click → start PAMC (if needed) and open the web UI.
cd "$(dirname "$0")" || exit 1

export PAMC_ZOMBIE_NO_PULSE_MS="${PAMC_ZOMBIE_NO_PULSE_MS:-60000}"
export PAMC_PULSE_SILENT_MS="${PAMC_PULSE_SILENT_MS:-90000}"

bash ./scripts/pamc-ctl.sh start
code=$?

echo ""
echo "────────────────────────────────────────"
echo "  PAMC Web:  http://127.0.0.1:3000"
echo "  Tắt server: double-click Stop hoặc:"
echo "             npm run stop"
echo "────────────────────────────────────────"
echo ""

if [ $code -ne 0 ]; then
  echo "Khởi động lỗi (code $code). Xem log: data/pamc.log"
  read -n 1 -s -r -p "Nhấn phím bất kỳ để đóng…"
  echo ""
  exit $code
fi

# Giữ Terminal mở vài giây để thấy PID; browser đã được open bởi pamc-ctl
sleep 2
exit 0
