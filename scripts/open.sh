#!/usr/bin/env bash
# Shared launcher for the source checkout and the socket-activated Linux package.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")/.."

strata_error() {
  printf 'Strata: %s\n' "$1" >&2
  if [[ -n ${DISPLAY:-${WAYLAND_DISPLAY:-}} ]]; then
    notify-send --app-name=Strata --urgency=critical 'Could not open Strata' "$1" 2>/dev/null || true
  fi
  exit 1
}

port=${PORT:-4317}
if [[ -f server/index.mjs ]]; then
  port=4317
  systemctl --user start strata.socket || strata_error 'Check systemctl --user status strata.socket.'
fi
[[ $port =~ ^[1-9][0-9]{0,4}$ ]] && ((port <= 65535)) || strata_error "Invalid port $port"
url="http://127.0.0.1:$port"
state="${XDG_STATE_HOME:-$HOME/.local/state}/strata"
mkdir -p -- "$state" || strata_error "Could not create $state"

# Concurrent clicks must share the same server. Never open an unrelated local app.
exec 9>"$state/launch-$port.lock"
flock -w 15 9 || strata_error "An earlier launch is taking too long. Check $state/server.log"
strata_ready() {
  local data
  if data=$(curl -q --noproxy '*' -s --max-time 2 "$url/api/health"); then
    jq -e '.ok == true and .app == "strata"' >/dev/null 2>&1 <<<"$data" ||
      strata_error "Another application is listening on port $port."
    return 0
  fi
  return 1
}

if [[ -f server/index.mjs ]]; then
  curl -q --noproxy '*' --silent --fail --max-time 15 "$url/api/health" |
    jq -e '.ok == true and .app == "strata"' >/dev/null ||
    strata_error 'Could not start Strata. Check journalctl --user -u strata.service.'
elif ! strata_ready; then
  [[ -s "${STRATA_DIST_DIR:-dist}/index.html" ]] || strata_error "Run npm run build in $PWD first."
  command -v node >/dev/null || strata_error 'Install Node.js 24.2 or newer to open Strata.'
  setsid -f node --import tsx server/index.ts --port "$port" 9>&- </dev/null >"$state/server.log" 2>&1
  for ((i=0; i<100; i++)); do
    if strata_ready; then break; fi
    sleep 0.1
  done
  ((i<100)) || strata_error "The local server did not start. Check $state/server.log"
fi
exec 9>&-

if [[ ${1:-} == --start-only ]]; then
  printf '%s/strata\n' "$url"
elif command -v omarchy >/dev/null; then
  exec omarchy launch or focus webapp '^(chrome|msedge)-127[.]0[.]0[.]1__strata-.*$' "$url/strata"
else
  exec xdg-open "$url/strata"
fi
