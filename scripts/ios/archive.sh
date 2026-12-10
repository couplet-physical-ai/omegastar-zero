#!/usr/bin/env bash
# Usage: scripts/ios/archive.sh [--unsigned] [--dry-run]
# Builds the iPhone app for release and archives it, then exports an .ipa for App Store Connect
# with scripts/ios/ExportOptions.plist. Settings come from the environment (see scripts/ios/lib.sh).
#   --unsigned  archive without signing (no Apple account needed); stops before the export
#   --dry-run   print the settings and every command without running them
# Output: $OMZ_IOS_OUT (default app/src-tauri/gen/apple/build/release): the .xcarchive and export/*.ipa.
# shellcheck source=scripts/ios/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() { sed -n '2,7p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

unsigned=0
for arg in "$@"; do
  case "$arg" in
    --unsigned) unsigned=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help) usage ;;
    *) usage ;;
  esac
done

valid_bundle_id "$IOS_BUNDLE_ID" || die "OMZ_IOS_BUNDLE_ID is not a bundle id: $IOS_BUNDLE_ID"
[[ "$IOS_BUILD_NUMBER" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] || die "OMZ_IOS_BUILD_NUMBER must be up to three dot-separated numbers: $IOS_BUILD_NUMBER"
if [[ "$unsigned" == 0 ]]; then
  [[ -n "$IOS_TEAM_ID" ]] || die "set OMZ_IOS_TEAM_ID to your Team ID, or pass --unsigned"
  valid_team_id "$IOS_TEAM_ID" || die "OMZ_IOS_TEAM_ID must be 10 letters and digits: $IOS_TEAM_ID"
fi

say "bundle id $IOS_BUNDLE_ID, build $IOS_BUILD_NUMBER, team ${IOS_TEAM_ID:-none}$([[ "$unsigned" == 1 ]] && echo ', unsigned')"
say "App Store Connect key: $(have_asc_key && echo "set ($ASC_KEY_ID)" || echo 'not set, Xcode uses the accounts it is signed in to')"
say "output: $IOS_OUT"

if [[ "$DRY_RUN" == 0 ]]; then
  need_macos
  need xcodebuild bun rustup plutil
  need_rust_ios aarch64-apple-ios
fi
export_asc_key

# The Tauri CLI builds the Rust library for Xcode's build phase, so it drives `xcodebuild archive`.
build=(bun run tauri ios build --ci --archive-only --target aarch64 --config "$(tauri_config)")
[[ "$unsigned" == 1 ]] && build+=(--no-sign)

protect_project
install_web_deps
(cd "$IOS_APP" && run "${build[@]}")

archive="$IOS_PROJECT/build/omz-app_iOS.xcarchive"
[[ "$DRY_RUN" == 1 || -d "$archive" ]] || die "no archive at $archive"
run mkdir -p "$IOS_OUT"
run rm -rf "$IOS_OUT/OmegastarZero.xcarchive"
run cp -R "$archive" "$IOS_OUT/OmegastarZero.xcarchive"

if [[ "$unsigned" == 1 ]]; then
  say "archived (unsigned): $IOS_OUT/OmegastarZero.xcarchive"
  exit 0
fi

options="$IOS_OUT/ExportOptions.plist"
run cp "$IOS_ROOT/scripts/ios/ExportOptions.plist" "$options"
run plutil -replace teamID -string "$IOS_TEAM_ID" "$options"
export_args=(-exportArchive -archivePath "$IOS_OUT/OmegastarZero.xcarchive" -exportPath "$IOS_OUT/export" -exportOptionsPlist "$options" -allowProvisioningUpdates)
if have_asc_key; then
  export_args+=(-authenticationKeyPath "$ASC_KEY_PATH" -authenticationKeyID "$ASC_KEY_ID" -authenticationKeyIssuerID "$ASC_ISSUER_ID")
fi
run xcodebuild "${export_args[@]}"
say "exported: $IOS_OUT/export (upload it with scripts/ios/upload-testflight.sh)"
