#!/usr/bin/env bash
# Persistent supervisor for the Exness daemon.
# Fixes the restart bug: the old wrapper gave up after 6 attempts and the
# password lived only in the parent shell environment, so any VM restart
# killed the daemon permanently and forced a fresh login (new "device").
# This supervisor restarts forever with backoff and reads the password from
# a private credential file (0600), never from chat.
#
# Single-instance: an flock is held for the supervisor's whole lifetime, so
# a second start (systemd unit, recovery job, manual nohup) exits cleanly
# instead of spawning a duplicate daemon and a duplicate broker login.
# Note: this script alone cannot survive a VM replacement (the process dies
# with the VM); deploy/mtused-exness.service plus the saved recovery job are
# what bring it back afterwards.
set -u
cd "$(dirname "$0")/.." || exit 1
RUN_DIR="${MT_USE_RUN_DIR:-run}"
if [ -z "${MT5_LOGIN:-}" ] && [ -f "$RUN_DIR/.exness-login" ]; then MT5_LOGIN="$(cat "$RUN_DIR/.exness-login")"; fi
export MT5_LOGIN="${MT5_LOGIN:?set MT5_LOGIN or create $RUN_DIR/.exness-login}"
export MT5_SERVER='Exness-MT5Real34'
export MT5_HOST=mt5real34.exwebterm.com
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
export MT5_PASSWORD_FILE="${MT5_PASSWORD_FILE:-$PWD/run/.exness-cred}"
SOCKET="$RUN_DIR/mtused-exness.sock"
LOG="$RUN_DIR/mtused-exness.log"
DAEMON_BIN="${MTUSED_GO_BIN:-./bin/mtused-go}"
mkdir -p "$RUN_DIR"

exec 9>"$RUN_DIR/.supervise-exness.lock"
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
  # A daemon that stayed up a while was healthy; do not keep an old,
  # grown backoff for its first crash after a long run.
  if [ "$ran" -ge 300 ]; then delay=3; fi
  echo "$(date -u +%FT%TZ) daemon exited after ${ran}s, restarting in ${delay}s" >> "$LOG"
  sleep "$delay"
  if [ "$delay" -lt 60 ]; then delay=$((delay * 2)); fi
done
