#!/usr/bin/env bash
set -euo pipefail

module_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

bash -n "$module_dir/scripts/run-terminal.sh"
bash -n "$module_dir/scripts/install-systemd.sh"

mkdir -p "$tmp/root" "$tmp/units"
: > "$tmp/root/.vncpasswd"
chmod 600 "$tmp/root/.vncpasswd"

SYSTEMD_UNIT_DIR="$tmp/units" \
MT5_WINE_ROOT="$tmp/root" \
MT5_WINE_USER="example-user" \
MT5_WINE_HOME="/home/example-user" \
WINE_BIN="$tmp/root/wine-11.6/bin/wine" \
SKIP_SYSTEMCTL_DAEMON_RELOAD=1 \
  "$module_dir/scripts/install-systemd.sh" >/dev/null

expected=(
  mt5-xvfb.service
  mt5-openbox.service
  mt5-x11vnc.service
  mt5-novnc.service
  mt5-terminal.service
  mt5-terminal.path
)
for unit in "${expected[@]}"; do
  test -f "$tmp/units/$unit"
done

if grep -R '__MT5_WINE_\|__WINE_BIN__' "$tmp/units" >/dev/null; then
  echo "Unrendered template placeholder remains" >&2
  exit 1
fi
grep -q -- '-localhost' "$tmp/units/mt5-x11vnc.service"
grep -q '127.0.0.1:6080 127.0.0.1:5900' "$tmp/units/mt5-novnc.service"
grep -q 'terminal64.exe /portable' "$tmp/units/mt5-terminal.service"

echo "mt5-wine-terminal template checks passed"
