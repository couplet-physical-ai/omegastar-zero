#!/usr/bin/env bash
# Usage: scripts/ios/upload-testflight.sh [--dry-run] [path/to/app.ipa]
# Validates the .ipa, then uploads it to App Store Connect, where it shows up in TestFlight once
# Apple has processed it. Needs ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH (an App Store Connect
# API key with the App Manager role). Without a path it takes the .ipa archive.sh exported.
#   --dry-run   print every command without running it
# shellcheck source=scripts/ios/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() { sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

ipa=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    -h | --help) usage ;;
    -*) usage ;;
    *) [[ -z "$ipa" ]] || usage; ipa="$arg" ;;
  esac
done

have_asc_key || die "set ASC_KEY_ID, ASC_ISSUER_ID and ASC_KEY_PATH (see docs/mobile/ios.md)"
if [[ -z "$ipa" ]]; then
  ipa="$(find "$IOS_OUT/export" -maxdepth 1 -name '*.ipa' 2>/dev/null | head -n 1 || true)"
  [[ -n "$ipa" || "$DRY_RUN" == 1 ]] || die "no .ipa in $IOS_OUT/export; run scripts/ios/archive.sh first"
  ipa="${ipa:-$IOS_OUT/export/Omegastar Zero.ipa}"
fi
if [[ "$DRY_RUN" == 0 ]]; then
  need_macos
  need xcrun
  [[ -f "$ipa" ]] || die "no such file: $ipa"
  [[ -f "$ASC_KEY_PATH" ]] || die "ASC_KEY_PATH does not name a file: $ASC_KEY_PATH"
fi

# altool looks for the key as AuthKey_<id>.p8 in API_PRIVATE_KEYS_DIR.
keys="$(mktemp -d)"
trap 'rm -rf "$keys"' EXIT
run cp "$ASC_KEY_PATH" "$keys/AuthKey_$ASC_KEY_ID.p8"
export API_PRIVATE_KEYS_DIR="$keys"

say "uploading $ipa with key $ASC_KEY_ID"
auth=(--apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID")
run xcrun altool --validate-app -f "$ipa" -t ios "${auth[@]}"
run xcrun altool --upload-app -f "$ipa" -t ios "${auth[@]}"
say "uploaded; the build appears in App Store Connect → TestFlight after processing"
