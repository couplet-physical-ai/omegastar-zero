#!/usr/bin/env bash
# Usage: scripts/check-published.sh vX.Y.Z [owner/repo] [--min-from A.B.C|null] [--manual true|false]
# Checks a published release the way servers and desktop apps find it. It only reads: gh api and curl, no writes.
#   - releases/latest is the tag, not a draft and not a prerelease.
#   - The asset names are exactly the names in SHA256SUMS, plus SHA256SUMS.
#   - Every asset, downloaded through its browser_download_url, matches SHA256SUMS.
#   - Each omzero tarball holds only files and directories, with omzero at the top.
#   - update.json is for the tag's version and says min_from and manual. Both are printed.
#     --min-from and --manual also check their values.
#   - latest.json is for the version, and releases/latest/download/latest.json is that file.
#   - No line of the release notes is manual_upgrade, which stops every in-place update.
# It prints one FAIL line per failed check and exits 1 when there is any.
# Downloads go to a temporary directory under $TMPDIR (else /tmp), removed at exit.
# The repository defaults to the origin remote's. Needs gh (signed in), curl, jq, tar and sha256sum.
set -euo pipefail
export GH_PROMPT_DISABLED=1 GIT_TERMINAL_PROMPT=0

usage() { sed -n '2,14p' "$0" >&2; exit 2; }

tag="" repo="" min_from="" manual=""
while (( $# )); do
  case "$1" in
    --min-from) shift; [[ "${1:-}" =~ ^(null|[0-9]+\.[0-9]+\.[0-9]+)$ ]] || usage; min_from="$1" ;;
    --manual) shift; [[ "${1:-}" =~ ^(true|false)$ ]] || usage; manual="$1" ;;
    -*) usage ;;
    *)
      if [[ -z "$tag" ]]; then tag="$1"
      elif [[ -z "$repo" ]]; then repo="$1"
      else usage
      fi ;;
  esac
  shift
done
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || usage
version="${tag#v}"
if [[ -z "$repo" ]]; then
  url=$(timeout 10 git -C "$(dirname "${BASH_SOURCE[0]}")" remote get-url origin)
  [[ "$url" =~ github\.com[:/]([^/]+/[^/]+)$ ]] || { echo "check-published: origin is not on GitHub; pass owner/repo" >&2; exit 2; }
  repo="${BASH_REMATCH[1]%.git}"
fi
[[ "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || usage

work=$(mktemp -d "${TMPDIR:-/tmp}/check-published.XXXXXX")
trap 'rm -rf "$work"' EXIT

failures=0
fail() { echo "FAIL $*"; failures=$((failures + 1)); }
ok() { echo "ok   $*"; }
api() { timeout 60 gh api -H "Accept: application/vnd.github+json" "$@"; }
# GitHub answers a release download with a redirect to its storage, which servers follow too.
fetch() { timeout 1200 curl -fsSL --proto '=https' --connect-timeout 20 --max-time 1100 -o "$2" "$1"; }
sum() { sha256sum "$1" | cut -d' ' -f1; }

echo "check-published: $repo $tag"

# What a server asks first: the latest release.
if api "repos/$repo/releases/latest" > "$work/latest-release.json"; then
  IFS=$'\t' read -r latest_tag latest_draft latest_pre < <(jq -r '[.tag_name, .draft, .prerelease] | @tsv' "$work/latest-release.json")
  if [[ "$latest_tag" == "$tag" ]]; then ok "releases/latest is $tag"; else fail "releases/latest is $latest_tag, not $tag"; fi
  [[ "$latest_draft" == false ]] || fail "releases/latest is a draft"
  [[ "$latest_pre" == false ]] || fail "releases/latest is a prerelease"
else
  fail "releases/latest does not answer"
fi

if ! api "repos/$repo/releases/tags/$tag" > "$work/release.json"; then
  fail "there is no published release for $tag"
  echo "check-published: $failures failed"
  exit 1
fi
[[ "$(jq -r .draft "$work/release.json")" == false ]] || fail "$tag is a draft"
[[ "$(jq -r .prerelease "$work/release.json")" == false ]] || fail "$tag is a prerelease"

# The notes: v0.2.5 reads a line that is only manual_upgrade (trimmed, backticks dropped, any case) as "use the installer".
if jq -e '(.body // "") | split("\n") | map(gsub("^\\s+|\\s+$"; "") | gsub("^`+|`+$"; "") | ascii_downcase) | any(. == "manual_upgrade")' \
  "$work/release.json" >/dev/null; then
  fail "a line of the release notes is manual_upgrade: servers will not update in place"
else
  ok "the release notes do not mark it manual_upgrade"
fi

jq -r '.assets[] | [.name, .browser_download_url] | @tsv' "$work/release.json" > "$work/assets.tsv"
cut -f1 "$work/assets.tsv" | sort > "$work/asset-names"
echo "     $(wc -l < "$work/asset-names") assets"

sums_url=$(awk -F'\t' '$1 == "SHA256SUMS" { print $2 }' "$work/assets.tsv")
if [[ -z "$sums_url" ]]; then
  fail "the release has no SHA256SUMS"
  : > "$work/SHA256SUMS"
elif ! fetch "$sums_url" "$work/SHA256SUMS"; then
  fail "SHA256SUMS does not download"
  : > "$work/SHA256SUMS"
fi
if grep -qvE '^[0-9a-f]{64} [ *][^ ]+$' "$work/SHA256SUMS"; then
  fail "SHA256SUMS has lines that are not '<sha256>  <name>'"
fi
awk '{ name = $2; sub(/^\*/, "", name); print name }' "$work/SHA256SUMS" | sort > "$work/sum-names"
while read -r name; do fail "SHA256SUMS names $name more than once"; done < <(uniq -d "$work/sum-names")
{ cat "$work/sum-names"; echo SHA256SUMS; } | sort -u > "$work/expected-names"
while read -r name; do fail "asset $name has no line in SHA256SUMS"; done < <(comm -23 "$work/asset-names" "$work/expected-names")
while read -r name; do fail "SHA256SUMS names $name, which is not an asset"; done < <(comm -13 "$work/asset-names" "$work/expected-names")
for name in update.json latest.json omegastar-zero.tgz omzero-x86_64-unknown-linux-gnu.tar.gz \
  omzero-aarch64-unknown-linux-gnu.tar.gz omzero-aarch64-apple-darwin.tar.gz; do
  grep -qxF "$name" "$work/asset-names" || fail "the release has no $name"
done

# Every asset through the URL servers and browsers use, one at a time so the disk holds one tarball at most.
mkdir -p "$work/asset"
while IFS=$'\t' read -r -u 3 name url; do
  [[ "$name" != SHA256SUMS ]] || continue
  file="$work/asset/$name"
  if ! fetch "$url" "$file"; then
    fail "$name does not download from its browser_download_url"
    continue
  fi
  want=$(awk -v name="$name" '{ n = $2; sub(/^\*/, "", n) } n == name { print $1; exit }' "$work/SHA256SUMS")
  got=$(sum "$file")
  if [[ -z "$want" ]]; then
    :
  elif [[ "$got" == "$want" ]]; then
    ok "$name matches SHA256SUMS"
  else
    fail "$name has sha256 $got, SHA256SUMS says $want"
  fi
  case "$name" in
    omzero-*.tar.gz)
      if listing=$(timeout 300 tar -tvzf "$file") && names=$(timeout 300 tar -tzf "$file"); then
        odd=$(grep -cv '^[-d]' <<<"$listing" || true)
        [[ "$odd" == 0 ]] || fail "$name holds links or special files ($odd): servers refuse it"
        grep -qxE '(\./)?omzero' <<<"$names" || fail "$name has no omzero at the top"
      else
        fail "$name is not a gzipped tar"
      fi ;;
    update.json | latest.json) cp "$file" "$work/$name" ;;
  esac
  rm -f "$file"
done 3< "$work/assets.tsv"

# update.json: what a server reads before it decides to update in place.
if [[ -f "$work/update.json" ]]; then
  if jq -e . "$work/update.json" >/dev/null 2>&1; then
    got_version=$(jq -r '.version' "$work/update.json")
    got_min=$(jq -c '.min_from' "$work/update.json")
    got_manual=$(jq -c '.manual' "$work/update.json")
    echo "     update.json: version $got_version, min_from $got_min, manual $got_manual"
    [[ "$got_version" == "$version" ]] || fail "update.json is for $got_version, not $version"
    jq -e 'has("min_from") and (.min_from == null or (.min_from | type) == "string")' "$work/update.json" >/dev/null \
      || fail "update.json has no min_from (null or a version)"
    jq -e '(.manual | type) == "boolean"' "$work/update.json" >/dev/null || fail "update.json has no manual true or false"
    if [[ -n "$min_from" ]]; then
      expect=$([[ "$min_from" == null ]] && echo null || echo "\"$min_from\"")
      [[ "$got_min" == "$expect" ]] || fail "update.json min_from is $got_min, not $expect"
    fi
    if [[ -n "$manual" && "$got_manual" != "$manual" ]]; then fail "update.json manual is $got_manual, not $manual"; fi
  else
    fail "update.json is not JSON"
  fi
fi

# latest.json: what desktop apps poll, through releases/latest/download.
if [[ -f "$work/latest.json" ]]; then
  got_version=$(jq -r '.version // empty' "$work/latest.json" 2>/dev/null || true)
  [[ "$got_version" == "$version" ]] || fail "latest.json is for ${got_version:-no version}, not $version"
  jq -e '.platforms["darwin-aarch64"] | (.signature | length) > 0 and (.url | type) == "string"' "$work/latest.json" >/dev/null 2>&1 \
    || fail "latest.json has no signed darwin-aarch64 entry"
  app_url=$(jq -r '.platforms["darwin-aarch64"].url // empty' "$work/latest.json" 2>/dev/null || true)
  [[ "$app_url" == "https://github.com/$repo/releases/download/$tag/"* ]] || fail "latest.json points at $app_url, not this release"
  if fetch "https://github.com/$repo/releases/latest/download/latest.json" "$work/latest-download.json"; then
    if cmp -s "$work/latest.json" "$work/latest-download.json"; then
      ok "releases/latest/download/latest.json is $tag's"
    else
      fail "releases/latest/download/latest.json is not $tag's"
    fi
  else
    fail "releases/latest/download/latest.json does not download"
  fi
fi

if (( failures )); then
  echo "check-published: $failures failed"
  exit 1
fi
echo "check-published: $tag is published as servers and desktop apps expect"
