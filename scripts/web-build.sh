#!/usr/bin/env bash
# Builds the web app into dist/web/ and packs it as dist/omegastar-zero-web.tar.gz.
# When packages/install-tui/scripts/build-web.sh exists, the install page goes into dist/web/install/.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
root="$PWD"
out="$root/dist/web"

rm -rf "$out" "$root/dist/omegastar-zero-web.tar.gz"
mkdir -p "$out"

(cd app && bun install --frozen-lockfile && bun run build)
cp -R app/dist/. "$out/"

install_tui="packages/install-tui/scripts/build-web.sh"
if [[ -f "$install_tui" ]]; then
  mkdir -p "$out/install"
  bash "$install_tui" "$out/install"
  [[ -f "$out/install/index.html" ]] || { echo "web-build: $install_tui wrote no index.html" >&2; exit 1; }
else
  echo "web-build: $install_tui not found; building without the install page" >&2
fi

tar -czf "$root/dist/omegastar-zero-web.tar.gz" -C "$root/dist" web
echo "web-build: $root/dist/omegastar-zero-web.tar.gz"
