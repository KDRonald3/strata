#!/usr/bin/env bash
# Optional access for the installed, single-user systemd service.
# Use an independent port so scripts, cookies and browser storage are isolated
# from other applications already served on the machine.
set -euo pipefail
umask 077
base="$HOME/.local/opt/strata"
config="$HOME/.config/strata/tailscale.json"
units="$HOME/.config/systemd/user"
socket="$units/strata.socket.d/20-strata-tailnet.conf"
service="$units/strata.service.d/20-strata-tailnet.conf"
target=http://127.0.0.1:14317
fail() { printf 'Strata: %s\n' "$*" >&2; exit 1; }
[[ -f "$base/current/SHA256SUMS" && -f "$base/current/scripts/tailscale.sh" ]] || fail 'Install a Tailscale-capable release first.'
exec 9>"$base/install.lock"
flock -w 15 9 || fail 'Another installation is in progress.'
show_links() {
  local dns
  dns=$(jq -er '.dns' "$config")
  printf 'http://%s/strata\nhttps://%s:4317/\n' "${dns%%.*}" "$dns"
}
if [[ ${1:-} == status ]]; then
  [[ -f "$config" ]] || fail 'Private access is not configured.'
  show_links
  exit
fi
[[ ${1:-} == enable || ${1:-} == disable ]] || fail 'Use enable, disable or status.'
routes=$(tailscale serve status --json)
if [[ $1 == enable ]]; then
  for path in "$socket" "$service" "$config"; do
    if [[ -e "$path" || -L "$path" ]]; then fail 'Private access is already configured. Check status.'; fi
  done
  jq -e '(.TCP["4317"] == null) and (.TCP["80"] == null)' <<<"$routes" >/dev/null || fail 'Serve already uses HTTPS port 4317 or HTTP port 80. Existing routes were left in place.'
  settings=$(tailscale status --json | jq -ce --argjson routes "$routes" '
    select(.BackendState=="Running" and .CurrentTailnet.MagicDNSEnabled and (.Self.Tags | length)==0) |
    {dns: (.Self.DNSName | rtrimstr(".")), login: .User[(.Self.UserID|tostring)].LoginName,port:14317} |
    .t3Proxy=$routes.Web[.dns+":443"].Handlers["/"].Proxy |
    select((.login|type)=="string" and (.login|length)>0 and (.dns|endswith(".ts.net")))
  ') || fail 'Sign in to a user-owned Tailscale machine with MagicDNS enabled.'
else
  [[ -f "$config" && -f "$socket" && -f "$service" ]] || fail 'Private access is not configured.'
  dns=$(jq -er '.dns' "$config")
  for route in "$dns:4317 /" "$dns:80 /strata"; do
    proxy=$(jq -r --arg h "${route% *}" --arg p "${route#* }" '.Web[$h].Handlers[$p].Proxy // empty' <<<"$routes")
    [[ -z "$proxy" || "$proxy" == "$target" ]] || fail 'Another app has taken this route. Inspect tailscale serve status before removing it.'
  done
fi
# Never interrupt running work or a browser holding an unsaved draft.
[[ $(systemctl --user show strata.service -p ActiveState --value) == inactive ]] || fail 'Close open Strata windows and let the workspace go idle before changing its sockets.'
if [[ $1 == disable ]]; then
  if jq -e --arg h "$dns:80" --arg t "$target" '.Web[$h].Handlers["/strata"].Proxy==$t' <<<"$routes" >/dev/null; then
    tailscale serve --yes --http=80 --set-path=/strata off
  fi
  if jq -e --arg h "$dns:4317" --arg t "$target" '.Web[$h].Handlers["/"].Proxy==$t' <<<"$routes" >/dev/null; then
    tailscale serve --yes --https=4317 --set-path=/ off
  fi
  rm -- "$config" "$socket" "$service"
  systemctl --user daemon-reload
  systemctl --user restart strata.socket
  exit
fi

added_https=0
added_shortcut=0
rollback() {
  if ((added_shortcut)); then tailscale serve --yes --http=80 --set-path=/strata off || true; fi
  if ((added_https)); then tailscale serve --yes --https=4317 --set-path=/ off || true; fi
  rm -f -- "$config" "$socket" "$service"
  systemctl --user daemon-reload
  systemctl --user restart strata.socket
}
mkdir -p -- "$(dirname "$socket")" "$(dirname "$service")" "$(dirname "$config")"
trap rollback EXIT
printf '%s\n' "$settings" >"$config"
printf '%s\n' '[Socket]' 'ListenStream=127.0.0.1:14317' >"$socket"
printf '%s\n' '[Service]' 'Environment=STRATA_TAILSCALE_CONFIG=%h/.config/strata/tailscale.json' >"$service"
systemctl --user daemon-reload
systemctl --user restart strata.socket
curl -q --noproxy '*' --silent --fail --max-time 15 http://127.0.0.1:4317/api/health |
  jq -e '.app=="strata" and .ok' >/dev/null || fail 'The updated service could not start.'
tailscale serve --bg --yes --https=4317 "$target"
added_https=1
tailscale serve --bg --yes --http=80 --set-path=/strata "$target"
added_shortcut=1
trap - EXIT
show_links
