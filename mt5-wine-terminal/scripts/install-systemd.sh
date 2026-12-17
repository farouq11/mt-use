#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
module_dir="$(cd "$script_dir/.." && pwd)"
unit_dir="${SYSTEMD_UNIT_DIR:-/etc/systemd/system}"
root="${MT5_WINE_ROOT:-$HOME/mt5-wine-terminal}"
user_name="${MT5_WINE_USER:-${SUDO_USER:-$USER}}"
home_dir="${MT5_WINE_HOME:-$HOME}"
wine_bin="${WINE_BIN:-$root/wine-11.6/bin/wine}"

for value in "$root" "$user_name" "$home_dir" "$wine_bin"; do
  if [[ "$value" == *$'\n'* || "$value" == *'|'* ]]; then
    echo "Unsafe template value: $value" >&2
    exit 1
  fi
done

if [[ ! -f "$root/.vncpasswd" ]]; then
  echo "Missing $root/.vncpasswd" >&2
  echo "Create it locally with: x11vnc -storepasswd '$root/.vncpasswd'" >&2
  exit 1
fi
perms="$(stat -c '%a' "$root/.vncpasswd")"
if [[ "$perms" != "600" && "$perms" != "400" ]]; then
  echo "VNC password file must have mode 600 or 400 (found $perms)." >&2
  exit 1
fi

mkdir -p "$unit_dir"
for template in "$module_dir"/systemd/*.in; do
  unit="$(basename "${template%.in}")"
  sed \
    -e "s|__MT5_WINE_ROOT__|$root|g" \
    -e "s|__MT5_WINE_USER__|$user_name|g" \
    -e "s|__MT5_WINE_HOME__|$home_dir|g" \
    -e "s|__WINE_BIN__|$wine_bin|g" \
    "$template" > "$unit_dir/$unit"
  chmod 644 "$unit_dir/$unit"
  echo "installed $unit_dir/$unit"
done

if [[ "${SKIP_SYSTEMCTL_DAEMON_RELOAD:-0}" != "1" ]]; then
  systemctl daemon-reload
fi
echo "Units installed but not enabled or started."
