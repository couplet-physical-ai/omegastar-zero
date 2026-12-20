#!/usr/bin/env bash
# Usage: scripts/build-release-dir.sh <out-dir> [version]
# Builds the assets of a release from the working tree as it is, into <out-dir>.
# It never runs git: no commit, tag or push.
# Use it to put a change on a box before it is released, such as an added server module.
# Point the box at the directory with OMZ_RELEASE_BASE (docs/admin/updates.md), as file:///… or over HTTP.
#
# It takes the release workflow's steps (.github/workflows/release.yml) for Linux servers:
#   1. the web app, as scripts/web-build.sh builds it, with Vite under Bun so an old Node does not matter;
#   2. omzero-tui with packages/install-tui/build.sh, when the tree has it;
#   3. omzero with server/build/compile.ts --release, for both Linux targets and for this Mac when run on one;
#   4. the tarballs with server/build/package.ts, and the workflow's check that they hold only files and directories;
#   5. update.json and SHA256SUMS.
#
# update.json is deploy/update.json when that is for this version. Otherwise min_from is null and manual false.
#
# [version] defaults to server/package.json's. A box updates only to a version newer than its own.
# Another version goes into server/package.json and app/package.json for the build. Both files are put back at exit.
# OMZ_TUI_DIR=<dir> takes the omzero-tui-<triple> builds from <dir> instead of building them.
# Needs bun 1.4.3, tar, jq and sha256sum or shasum.
set -euo pipefail
export GIT_TERMINAL_PROMPT=0 CI=1

usage() { sed -n '2,20p' "$0" >&2; exit 2; }
[[ $# -ge 1 && $# -le 2 && "$1" != -* ]] || usage
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
mkdir -p "$1"
out=$(cd "$1" && pwd)
[[ -z "$(ls -A "$out")" ]] || { echo "build-release-dir: $out is not empty; pick a new or empty directory" >&2; exit 2; }
tui_dir=""
if [[ -n "${OMZ_TUI_DIR:-}" ]]; then tui_dir=$(cd "$OMZ_TUI_DIR" && pwd); fi
cd "$root"
current=$(jq -r .version server/package.json)
version=${2:-$current}
version=${version#v}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || usage

step() { printf '== %s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
work=$(mktemp -d "${TMPDIR:-/tmp}/build-release-dir.XXXXXX")
restore() {
  [[ ! -f "$work/server-package.json" ]] || cat "$work/server-package.json" > server/package.json
  [[ ! -f "$work/app-package.json" ]] || cat "$work/app-package.json" > app/package.json
  rm -rf "$work"
}
trap restore EXIT
trap 'exit 130' INT TERM HUP

if [[ "$version" != "$current" ]]; then
  step "version $version for this build; server/package.json says $current and gets it back at exit"
  cp server/package.json "$work/server-package.json"
  cp app/package.json "$work/app-package.json"
  for file in server/package.json app/package.json; do
    jq --arg version "$version" '.version = $version' "$file" > "$work/next.json"
    cat "$work/next.json" > "$file"
  done
fi

step "web app"
rm -rf dist/web dist/omegastar-zero-web.tar.gz
mkdir -p dist/web
(cd app && timeout 900 bun install --frozen-lockfile && timeout 1800 bun --bun run build)
cp -R app/dist/. dist/web/
tar -czf dist/omegastar-zero-web.tar.gz -C dist web

if [[ -z "$tui_dir" && -f packages/install-tui/build.sh ]]; then
  step "omzero-tui"
  timeout 1800 bash packages/install-tui/build.sh
  tui_dir="$root/packages/install-tui/dist"
fi
tui=()
[[ -z "$tui_dir" ]] || tui=(--tui "$tui_dir")

# package.ts packs every target it finds a binary for, so this script keeps its own bin dir: no stale target slips in.
targets=(--target x86_64-unknown-linux-gnu --target aarch64-unknown-linux-gnu)
[[ "$(uname -s)-$(uname -m)" != Darwin-arm64 ]] || targets+=(--target aarch64-apple-darwin)
bin="$root/dist/build-release-dir"
step "omzero $version"
(cd server && timeout 900 bun install --frozen-lockfile && timeout 3600 bun build/compile.ts "${targets[@]}" --outdir "$bin" --release "$version")

step "tarballs"
timeout 900 bun server/build/package.ts --bin-dir "$bin" --web dist/omegastar-zero-web.tar.gz "${tui[@]}" --out "$out"
for tarball in "$out"/omzero-*.tar.gz; do
  listing=$(tar -tvzf "$tarball")
  odd=$(grep -v '^[-d]' <<<"$listing" || true)
  if [[ -n "$odd" ]]; then
    echo "$tarball holds entries that are neither regular files nor directories; servers refuse it:" >&2
    echo "$odd" >&2
    exit 1
  fi
  names=$(tar -tzf "$tarball")
  grep -qxE '(\./)?omzero' <<<"$names" || { echo "$tarball has no omzero at the top" >&2; exit 1; }
done
cp dist/omegastar-zero-web.tar.gz "$out/"

step "update.json and SHA256SUMS"
if [[ -f deploy/update.json ]] && jq -e --arg version "$version" '.version == $version and (.manual | type) == "boolean"' \
  deploy/update.json >/dev/null; then
  cp deploy/update.json "$out/update.json"
else
  jq -n --arg version "$version" '{version: $version, min_from: null, manual: false, notes_url: null}' > "$out/update.json"
fi
if command -v sha256sum >/dev/null; then hash=(sha256sum); else hash=(shasum -a 256); fi
(cd "$out" && "${hash[@]}" -- * > SHA256SUMS)
cat "$out/update.json" "$out/SHA256SUMS"
step "done: $out"
echo "On a box, set OMZ_RELEASE_BASE=file://$out in the server's environment, then run omzero server update check."
