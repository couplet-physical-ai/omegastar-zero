#!/usr/bin/env bash
# Builds the standalone omzero-tui binaries (no bun or node needed where they run):
#   dist/omzero-tui-x86_64-unknown-linux-gnu
#   dist/omzero-tui-aarch64-unknown-linux-gnu
# Run from anywhere with bun >= 1.3.14. Each binary embeds OpenTUI's native library for its own platform only.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

# Every platform's native package, so either target can be built from any machine.
bun install --frozen-lockfile --os='*' --cpu='*'

rm -rf dist
mkdir -p dist

native=(darwin-x64 darwin-arm64 linux-x64 linux-arm64 linux-x64-musl linux-arm64-musl win32-x64 win32-arm64)

build() {
  local bun_target=$1 platform=$2 triple=$3
  local externals=()
  for other in "${native[@]}"; do
    [[ $other == "$platform" ]] || externals+=(--external "@opentui/core-$other")
  done
  bun build src/main.ts --compile --minify --target="$bun_target" \
    --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
    "${externals[@]}" --outfile "dist/omzero-tui-$triple"
}

build bun-linux-x64 linux-x64 x86_64-unknown-linux-gnu
build bun-linux-arm64 linux-arm64 aarch64-unknown-linux-gnu

ls -l dist/
