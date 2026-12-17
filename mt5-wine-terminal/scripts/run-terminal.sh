#!/usr/bin/env bash
set -euo pipefail

root="${MT5_WINE_ROOT:-$HOME/mt5-wine-terminal}"
wine_bin="${WINE_BIN:-$root/wine-11.6/bin/wine}"
terminal_exe="${MT5_TERMINAL_EXE:-$root/MT5/terminal64.exe}"

export DISPLAY="${DISPLAY:-:99}"
export WINEPREFIX="${WINEPREFIX:-$root/prefix}"
export WINEDEBUG="${WINEDEBUG:--all}"

if [[ ! -x "$wine_bin" ]]; then
  echo "Wine executable not found or not executable: $wine_bin" >&2
  exit 1
fi
if [[ ! -f "$terminal_exe" ]]; then
  echo "MT5 terminal not found: $terminal_exe" >&2
  echo "Provide an official portable MT5 folder; this script does not download or install it." >&2
  exit 1
fi

mkdir -p "$WINEPREFIX"

exec "$wine_bin" "$terminal_exe" /portable "$@"
