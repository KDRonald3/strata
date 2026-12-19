#!/usr/bin/env bash
# Run from an extracted, verified package. The service takes no user credentials.
set -euo pipefail
umask 077
cd -- "$(dirname -- "$(realpath -- "${BASH_SOURCE[0]}")")"
fail() { printf 'Strata: %s\n' "$*" >&2; exit 1; }
[[ $(uname -sm) == 'Linux x86_64' ]] || fail 'This release requires x86-64 Linux.'
for tool in omarchy systemctl curl jq flock desktop-file-edit desktop-file-validate; do
  command -v "$tool" >/dev/null || fail "Install $tool first."
done
/usr/bin/node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exitCode = major < 24 || (major === 24 && minor < 2) ? 1 : 0' ||
  fail 'Install Node.js 24.2 or newer at /usr/bin/node.'
[[ -f SHA256SUMS && -f server/index.mjs && -f dist/index.html ]] || fail 'Extract the Strata release first.'
sha256sum --check --quiet --strict SHA256SUMS || fail 'Damaged release. Check the archive and extract again.'

base="$HOME/.local/opt/strata"
units="$HOME/.config/systemd/user"
bin="$HOME/.local/bin/strata"
desktop="$HOME/.local/share/applications/Strata.desktop"
icon="$HOME/.local/share/icons/hicolor/256x256/apps/strata.png"
version=$(sha256sum SHA256SUMS | cut -c1-16)
release="$base/releases/$version"
install -d -m 700 "$base" "$base/releases"
exec 9>"$base/install.lock"
flock -w 15 9 || fail 'Another installation is in progress.'
if [[ ! -f "$base/current/SHA256SUMS" ]]; then
  for path in "$bin" "$base/current" "$desktop" "$icon" "$units/strata.socket" "$units/strata.service"; do
    if [[ -e "$path" || -L "$path" ]]; then fail "Existing file at $path. Check it before installing."; fi
  done
  if /usr/bin/node -e 'const server = require("node:net").createServer(); server.on("error", () => process.exit(0)); server.listen(4317, "127.0.0.1", () => process.exit(1))'; then
    fail 'Another service is using 127.0.0.1:4317.'
  fi
fi
stage=$(mktemp -d "$base/.install-XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
if [[ ! -d "$release" ]]; then
  mkdir "$stage/package"
  cp -a -- SHA256SUMS install.sh scripts server node_modules model dist licenses strata.png "$stage/package/"
  (cd "$stage/package" && sha256sum --check --quiet --strict SHA256SUMS)
  mv -T -- "$stage/package" "$release"
else
  (cd "$release" && sha256sum --check --quiet --strict SHA256SUMS)
fi
mkdir -p -- "$units" "$HOME/.local/bin"
ln -s -- "releases/$version" "$stage/current"
mv -Tf -- "$stage/current" "$base/current"
ln -s -- "$base/current/scripts/open.sh" "$stage/strata"
mv -Tf -- "$stage/strata" "$bin"
install -m 600 -- scripts/strata.service scripts/strata.socket "$units/"
systemctl --user daemon-reload
# An existing server continues on its original release until it becomes idle.
systemctl --user enable --now strata.socket
omarchy webapp install Strata http://127.0.0.1:4317/strata "$release/strata.png" "\"$bin\""
# Omarchy supplies a Chromium class. Edge uses a different Wayland app ID.
class=$(omarchy webapp window class http://127.0.0.1:4317/strata)
if [[ $(omarchy cmd default browser) == microsoft-edge* ]]; then class="msedge-${class#chrome-}"; fi
desktop-file-edit --set-key=StartupWMClass --set-value="$class" \
  --set-key=Comment --set-value='Design software architecture with canvases, version history and T3 Code' \
  --add-category=Development --set-key=Keywords --set-value='Architecture;Canvas;Design;Systems;T3 Code;' "$desktop"
desktop-file-validate "$desktop"
printf 'Installed Strata %s. Open Strata from the app launcher.\n' "$version"
