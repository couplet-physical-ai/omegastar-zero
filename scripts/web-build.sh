#!/usr/bin/env bash
# Builds the web app into dist/web/ and packs it as dist/omegastar-zero-web.tar.gz.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
root="$PWD"
out="$root/dist/web"

rm -rf "$out" "$root/dist/omegastar-zero-web.tar.gz"
mkdir -p "$out"

(cd app && bun install --frozen-lockfile && bun run build)
cp -R app/dist/. "$out/"

tar -czf "$root/dist/omegastar-zero-web.tar.gz" -C "$root/dist" web
echo "web-build: $root/dist/omegastar-zero-web.tar.gz"
