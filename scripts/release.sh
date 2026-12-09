#!/usr/bin/env bash
# Usage: scripts/release.sh vX.Y.Z [--dry-run]
# Sets every package version to X.Y.Z, commits, tags vX.Y.Z and pushes both; the tag starts the release workflow.
# With --dry-run it shows the version changes and puts the files back.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export GIT_TERMINAL_PROMPT=0

usage() { echo "usage: scripts/release.sh vX.Y.Z [--dry-run]" >&2; exit 2; }

tag="" dry=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    v*) [[ -z "$tag" ]] || usage; tag="$arg" ;;
    *) usage ;;
  esac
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

cargo_files=(crates/*/Cargo.toml app/src-tauri/Cargo.toml)
json_files=(app/package.json packages/installer/package.json app/src-tauri/tauri.conf.json)
for file in "${cargo_files[@]}"; do
  perl -0pi -e 's/^version = "[^"]*"/version = "'"$version"'"/m' "$file"
done
for file in "${json_files[@]}"; do
  perl -0pi -e 's/"version": "[^"]*"/"version": "'"$version"'"/' "$file"
done
timeout 300 cargo update --workspace --offline --quiet

for file in "${cargo_files[@]}"; do
  grep -q "^version = \"$version\"$" "$file" || { echo "release: $file has no version line" >&2; exit 1; }
done
for file in "${json_files[@]}"; do
  grep -q "\"version\": \"$version\"" "$file" || { echo "release: $file has no version field" >&2; exit 1; }
done

git --no-pager diff --stat
if (( dry )); then
  git checkout -- .
  echo "release: dry run, would commit, tag and push $tag"
  exit 0
fi

git commit -s -q -am "Release $tag"
git tag -a "$tag" -m "Omegastar Zero $tag"
timeout 120 git push -q origin HEAD:main
timeout 120 git push -q origin "$tag"
echo "release: pushed $tag; the release workflow builds and publishes it"
