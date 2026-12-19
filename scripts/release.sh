#!/usr/bin/env bash
# Usage: scripts/release.sh vX.Y.Z [--manual] [--min-from A.B.C] [--dry-run]
# Sets every package version to X.Y.Z, writes deploy/update.json, commits, tags vX.Y.Z and pushes both.
# The tag starts the release workflow, which publishes deploy/update.json as the release's update.json.
# --manual: servers must not update to this release from the app (Settings > Server > Updates).
#   Admins run the installer for it.
# --min-from A.B.C: only servers on A.B.C or newer update from the app.
# With --dry-run it shows the version changes and puts the files back.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export GIT_TERMINAL_PROMPT=0

usage() { echo "usage: scripts/release.sh vX.Y.Z [--manual] [--min-from A.B.C] [--dry-run]" >&2; exit 2; }

tag="" dry=0 manual=false min_from=""
while (( $# )); do
  case "$1" in
    --dry-run) dry=1 ;;
    --manual) manual=true ;;
    --min-from) shift; [[ "${1:-}" =~ ^v?([0-9]+\.[0-9]+\.[0-9]+)$ ]] || usage; min_from="${BASH_REMATCH[1]}" ;;
    v*) [[ -z "$tag" ]] || usage; tag="$1" ;;
    *) usage ;;
  esac
  shift
done
[[ "$tag" =~ ^v([0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?)$ ]] || usage
version="${BASH_REMATCH[1]}"

[[ -z "$(git status --porcelain)" ]] || { echo "release: the working tree has changes; commit or stash them" >&2; exit 1; }
timeout 60 git fetch -q origin main --tags
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
  echo "release: HEAD is not origin/main" >&2
  (( dry )) || exit 1
fi
if git rev-parse -q --verify "refs/tags/$tag" >/dev/null; then
  echo "release: tag $tag already exists" >&2
  exit 1
fi

# The Rust packages: the desktop shell and what is left in crates/ (crates/omz-profile once the server is TypeScript).
shopt -s nullglob
cargo_files=(crates/*/Cargo.toml app/src-tauri/Cargo.toml)
shopt -u nullglob
# server/package.json is the version omzero prints; the release workflow fails a tag that does not match it.
json_files=(app/package.json packages/installer/package.json app/src-tauri/tauri.conf.json server/package.json)
for file in "${cargo_files[@]}"; do
  perl -0pi -e 's/^version = "[^"]*"/version = "'"$version"'"/m' "$file"
done
for file in "${json_files[@]}"; do
  perl -0pi -e 's/"version": "[^"]*"/"version": "'"$version"'"/' "$file"
done
timeout 300 cargo update --workspace --offline --quiet
# What servers read before they update themselves: see docs/admin/updates.md.
min_json="null"
[[ -z "$min_from" ]] || min_json="\"$min_from\""
mkdir -p deploy
cat > deploy/update.json <<JSON
{
  "version": "$version",
  "min_from": $min_json,
  "manual": $manual,
  "notes_url": "https://github.com/couplet-physical-ai/omegastar-zero/releases/tag/$tag"
}
JSON

for file in "${cargo_files[@]}"; do
  grep -q "^version = \"$version\"$" "$file" || { echo "release: $file has no version line" >&2; exit 1; }
done
for file in "${json_files[@]}"; do
  grep -q "\"version\": \"$version\"" "$file" || { echo "release: $file has no version field" >&2; exit 1; }
done

git --no-pager diff --stat
cat deploy/update.json
if (( dry )); then
  git checkout -- .
  git clean -fq -- deploy/update.json
  echo "release: dry run, would commit, tag and push $tag"
  exit 0
fi

git add deploy/update.json
git commit -s -q -am "Release $tag"
git tag -a "$tag" -m "Omegastar Zero $tag"
timeout 120 git push -q origin HEAD:main
timeout 120 git push -q origin "$tag"
echo "release: pushed $tag; the release workflow builds and publishes it"
