#!/usr/bin/env bash
# Usage: scripts/ios/screenshots.sh [--no-build] [--dry-run] <server-url> <out-dir>
#
# Takes the iPhone screenshot set against a running server.
# It covers sign-in, People, Chat, Docs, Notifications, Settings, Passwords with Face ID,
# the dark theme and the Home Screen badge.
# PNGs land in <out-dir> as 01-connect.png, 02-sign-in.png and so on.
# Needs a Mac with Xcode, and Maestro (https://maestro.dev) with Java 17 or later (JAVA_HOME).
#
# Settings, from the environment:
#   OMZ_SHOT_FINGERPRINT   the server's certificate fingerprint (SHA-256 hex).
#   OMZ_SHOT_EMAIL         the account's email.
#   OMZ_SHOT_PASSWORD      its password.
#   OMZ_SHOT_VAULT         its Passwords master password.
#
# Optional:
#   OMZ_SHOT_CHANNEL       chat channel (general).
#   OMZ_SHOT_PAGE          a Docs page to open when the Docs home lists it.
#   OMZ_IOS_SIM_UDID       the simulator, booted if needed; by default the first available iPhone.
#   OMZ_SHOT_WORK          keeps Maestro's output there, including the screen of a failed step, for a look afterwards.
#
# The app is built and installed fresh, so the run starts signed out.
#   --no-build   install the last simulator build instead of building.
#   --dry-run    print every command without running it.
# shellcheck source=scripts/ios/lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() { sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2; exit 2; }

build=1 server="" out=""
for arg in "$@"; do
  case "$arg" in
    --no-build) build=0 ;;
    --dry-run) DRY_RUN=1 ;;
    -h | --help | -*) usage ;;
    *) if [[ -z "$server" ]]; then server="$arg"; elif [[ -z "$out" ]]; then out="$arg"; else usage; fi ;;
  esac
done
[[ -n "$server" && -n "$out" ]] || usage
[[ "$server" =~ ^https://[^/]+$ ]] || die "the server URL looks like https://host:7443 (no path)"
for var in OMZ_SHOT_FINGERPRINT OMZ_SHOT_EMAIL OMZ_SHOT_PASSWORD OMZ_SHOT_VAULT; do
  [[ -n "${!var:-}" || "$DRY_RUN" == 1 ]] || die "set $var (see the top of this script)"
done

export PATH="$HOME/.maestro/bin:$PATH" MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true MAESTRO_DISABLE_UPDATE_CHECK=true
if [[ "$DRY_RUN" == 0 ]]; then
  need_macos
  need xcrun maestro
  "${JAVA_HOME:+$JAVA_HOME/bin/}java" -version >/dev/null 2>&1 || die "Maestro needs Java 17 or later: set JAVA_HOME (see docs/mobile/ios.md)"
fi

udid="${OMZ_IOS_SIM_UDID:-}"
if [[ -z "$udid" && "$DRY_RUN" == 0 ]]; then
  udid="$(xcrun simctl list devices available | awk '/^ +iPhone.*\([0-9A-F-]{36}\)/ { match($0, /[0-9A-F-]{36}/); print substr($0, RSTART, RLENGTH); exit }')"
  [[ -n "$udid" ]] || die "no available iPhone simulator; set OMZ_IOS_SIM_UDID"
fi
udid="${udid:-SIMULATOR-UDID}"
app="$IOS_PROJECT/build/arm64-sim/Omegastar Zero.app"
run mkdir -p "$out"

sim() { run xcrun simctl "$1" "$udid" "${@:2}"; }
shot() {
  say "shot $1"
  sim io screenshot "$out/$1.png" >/dev/null
}
# Maestro hands MAESTRO_* variables to the flows, which keeps the passwords out of the command line.
export MAESTRO_OMZ_PASSWORD="${OMZ_SHOT_PASSWORD:-}" MAESTRO_OMZ_VAULT="${OMZ_SHOT_VAULT:-}"
# Runs one flow; its takeScreenshot steps are collected into the output directory afterwards.
flow() {
  run maestro test -p=ios --udid="$udid" --test-output-dir="$work/$1" --debug-output="$work/$1" \
    -e APP_ID="$IOS_BUNDLE_ID" -e SERVER="$server" -e FINGERPRINT="${OMZ_SHOT_FINGERPRINT:-}" -e EMAIL="${OMZ_SHOT_EMAIL:-}" \
    -e CHANNEL="${OMZ_SHOT_CHANNEL:-general}" -e PAGE="${OMZ_SHOT_PAGE:-How we work}" \
    "$IOS_ROOT/scripts/ios/flows/$1.yaml" || failed=$?
  [[ "$DRY_RUN" == 1 ]] || find "$work/$1" -path '*takeScreenshot*' -name '*.png' -exec cp {} "$out/" \;
  [[ -z "${failed:-}" ]] || die "flow $1 failed; its last screen: $(find "$work/$1" -name '*.png' ! -path '*takeScreenshot*' | head -1)"
}

[[ "$build" == 1 ]] && protect_project
work="${OMZ_SHOT_WORK:-}"
if [[ -z "$work" ]]; then
  work="$(mktemp -d)"
  trap 'restore_project; rm -rf "$work"' EXIT
else
  trap restore_project EXIT
fi
if [[ "$build" == 1 ]]; then
  install_web_deps
  (cd "$IOS_APP" && run bun run tauri ios build --ci --debug --target aarch64-sim --config "$(tauri_config)")
fi
[[ "$DRY_RUN" == 1 || -d "$app" ]] || die "no simulator build at $app; run without --no-build"

say "simulator $udid"
if [[ "$DRY_RUN" == 1 ]] || ! xcrun simctl list devices booted | grep -q "$udid"; then sim boot; fi
sim status_bar override --time 9:41 --batteryState charged --batteryLevel 100 --wifiBars 3 --cellularBars 4 --operatorName ""
# A clean start: no app data, no keychain items, notifications not yet allowed.
sim uninstall "$IOS_BUNDLE_ID" || true
sim keychain reset
# A fresh simulator explains swipe typing the first time the keyboard opens, over the app.
sim spawn defaults write com.apple.keyboard.preferences DidShowContinuousPathIntroduction -bool true
sim install "$app"

flow screens-a
# A notification while the app is open shows as a banner.
sim push "$IOS_BUNDLE_ID" "$IOS_ROOT/scripts/ios/sample-push.json"
# Right after the permission flow the banner can take a few seconds to come in; it stays about six.
[[ "$DRY_RUN" == 1 ]] || sleep 4
shot 09-banner
# The app's own link scheme opens a screen; iOS asks before it hands the link over, and screens-b answers.
sim openurl "omegastarzero://settings/notifications"

# Face ID: enrol a face, turn on Face ID unlock, lock, then answer the prompt with a matching face.
sim spawn notifyutil -s com.apple.BiometricKit.enrollmentChanged 1
sim spawn notifyutil -p com.apple.BiometricKit.enrollmentChanged
flow screens-b
[[ "$DRY_RUN" == 1 ]] || sleep 2
shot 14-face-id-prompt
sim spawn notifyutil -p com.apple.BiometricKit_Sim.pearl.match
[[ "$DRY_RUN" == 1 ]] || sleep 6
shot 15-face-id-unlocked

flow screens-c
# Taken after Maestro is done, so its driver app is gone from the Home Screen.
shot 18-home-badge
sim status_bar clear
say "screenshots in $out"
