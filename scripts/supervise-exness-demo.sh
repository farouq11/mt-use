#!/usr/bin/env bash
# Persistent supervisor for the Exness demo daemon (Standard, trial server).
# Same single-instance/backoff pattern as supervise-exness.sh; the password
# is read from a private credential file (0600), never from chat.
set -u
cd "$(dirname "$0")/.." || exit 1
RUN_DIR="${MT_USE_RUN_DIR:-run}"
if [ -z "${MT5_LOGIN:-}" ] && [ -f "$RUN_DIR/.exness-demo-login" ]; then MT5_LOGIN="$(cat "$RUN_DIR/.exness-demo-login")"; fi
export MT5_LOGIN="${MT5_LOGIN:?set MT5_LOGIN or create $RUN_DIR/.exness-demo-login}"
export MT5_SERVER='Exness-MT5Trial16'
export MT5_HOST=mt5trial16.exwebterm.com
export MT_USE_ALLOW_TRADING=1
# Stable egress: route through the local SOCKS5 tunnel when it is up, so
# the broker sees one fixed exit IP instead of this VM's rotating direct
# egress (whose changes can invalidate the resume token). An explicit
# MT_USE_PROXY always wins; MT_USE_PROXY=direct disables the tunnel.
if [ -z "${MT_USE_PROXY:-}" ]; then
  if (exec 3<>/dev/tcp/127.0.0.1/10808) 2>/dev/null; then
    exec 3>&- 3<&-
    export MT_USE_PROXY="socks5h://127.0.0.1:10808"
  fi
elif [ "${MT_USE_PROXY}" = "direct" ]; then
  unset MT_USE_PROXY
fi
export MT5_PASSWORD_FILE="${MT5_PASSWORD_FILE:-$PWD/run/.exness-demo-cred}"
SOCKET="$RUN_DIR/mtused-exness-demo.sock"
LOG="$RUN_DIR/mtused-exness-demo.log"
DAEMON_BIN="${MTUSED_GO_BIN:-./bin/mtused-go}"
mkdir -p "$RUN_DIR"

exec 9>"$RUN_DIR/.supervise-exness-demo.lock"
if ! flock -n 9; then
  echo "$(date -u +%FT%TZ) supervisor already running; not starting a duplicate" >> "$LOG"
  exit 0
fi

child=""
trap 'if [ -n "$child" ]; then kill "$child" 2>/dev/null; fi; exit 0' TERM INT

delay=3
while true; do
  rm -f "$SOCKET"
  started=$(date +%s)
  "$DAEMON_BIN" -socket "$SOCKET" >> "$LOG" 2>&1 &
  child=$!
  wait "$child"
  child=""
  ran=$(( $(date +%s) - started ))
  if [ "$ran" -ge 300 ]; then delay=3; fi
  echo "$(date -u +%FT%TZ) daemon exited after ${ran}s, restarting in ${delay}s" >> "$LOG"
  sleep "$delay"
  if [ "$delay" -lt 60 ]; then delay=$((delay * 2)); fi
done
