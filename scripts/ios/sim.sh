#!/usr/bin/env bash
# Usage: scripts/ios/sim.sh [--dry-run] [--device "iPhone 17 Pro"]
# Builds the app for the iOS simulator, boots a simulator, installs the app and starts it.
# Needs no Apple account. OMZ_IOS_SIM_UDID picks a simulator by id instead of by name.
#   --device NAME  the simulator to use (default: the first available iPhone)
#   --dry-run      print every command without running it
# shellcheck source=scripts/ios/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() { sed -n '2,6p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

device=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --device) [[ $# -ge 2 ]] || usage; device="$2"; shift ;;
    -h | --help) usage ;;
    *) usage ;;
  esac
  shift
done

valid_bundle_id "$IOS_BUNDLE_ID" || die "OMZ_IOS_BUNDLE_ID is not a bundle id: $IOS_BUNDLE_ID"
if [[ "$DRY_RUN" == 0 ]]; then
  need_macos
  need xcrun bun rustup
  need_rust_ios aarch64-apple-ios-sim
fi

# The udid of the named simulator, or of the first available iPhone.
pick_simulator() {
  xcrun simctl list devices available | awk -v want="$1" '
    /^ +.+\([0-9A-F-]{36}\)/ {
      name = $0; sub(/^ +/, "", name); sub(/ \([0-9A-F-]{36}\).*/, "", name)
      match($0, /[0-9A-F-]{36}/); id = substr($0, RSTART, RLENGTH)
      if ((want == "" && name ~ /^iPhone/) || name == want) { print id; exit }
    }'
}

protect_project
install_web_deps
(cd "$IOS_APP" && run bun run tauri ios build --ci --debug --target aarch64-sim --config "$(tauri_config)")
app="$IOS_PROJECT/build/arm64-sim/Omegastar Zero.app"

udid="${OMZ_IOS_SIM_UDID:-}"
if [[ -z "$udid" && "$DRY_RUN" == 0 ]]; then
  udid="$(pick_simulator "$device")"
  [[ -n "$udid" ]] || die "no available simulator named '${device:-iPhone…}'; see: xcrun simctl list devices available"
fi
udid="${udid:-SIMULATOR-UDID}"
say "simulator $udid"
if [[ "$DRY_RUN" == 1 ]] || ! xcrun simctl list devices booted | grep -q "$udid"; then
  run xcrun simctl boot "$udid"
fi
run open -a "$(simulator_app)" --args -CurrentDeviceUDID "$udid" || true
run xcrun simctl install "$udid" "$app"
run xcrun simctl launch "$udid" "$IOS_BUNDLE_ID"
say "running $IOS_BUNDLE_ID; send a test push with: xcrun simctl push $udid $IOS_BUNDLE_ID payload.json"
