# shellcheck shell=bash disable=SC2034
# Shared by the iOS scripts; source it, do not run it.
# Every setting comes from the environment, so nothing personal lives in the repository:
#   OMZ_IOS_BUNDLE_ID     bundle id, default org.omegastarzero.app (use your own, e.g. com.yourname.omz)
#   OMZ_IOS_TEAM_ID       your Apple developer Team ID; leave it empty for unsigned or simulator builds
#   OMZ_IOS_BUILD_NUMBER  CFBundleVersion, default the UTC time as yyyymmddHHMM so each upload is higher
#   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_PATH
#                         an App Store Connect API key (.p8).
#                         Xcode creates certificates and profiles with it; altool uploads with it.

set -euo pipefail

IOS_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IOS_APP="$IOS_ROOT/app"
IOS_PROJECT="$IOS_APP/src-tauri/gen/apple"
IOS_OUT="${OMZ_IOS_OUT:-$IOS_PROJECT/build/release}"
IOS_BUNDLE_ID="${OMZ_IOS_BUNDLE_ID:-org.omegastarzero.app}"
IOS_TEAM_ID="${OMZ_IOS_TEAM_ID:-}"
IOS_BUILD_NUMBER="${OMZ_IOS_BUILD_NUMBER:-$(date -u +%Y%m%d%H%M)}"
DRY_RUN=0

# The Xcode to build with: DEVELOPER_DIR, else the selected Xcode, else /Applications/Xcode.app
# (when xcode-select points at the command line tools).
# The Tauri CLI starts xcodebuild without DEVELOPER_DIR, so that Xcode's tools go first on PATH too.
if [[ -z "${DEVELOPER_DIR:-}" ]]; then
  DEVELOPER_DIR="$(xcode-select -p 2>/dev/null || true)"
  [[ "$DEVELOPER_DIR" == *.app/Contents/Developer ]] || DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
if [[ -d "$DEVELOPER_DIR" ]]; then
  export DEVELOPER_DIR PATH="$DEVELOPER_DIR/usr/bin:$PATH"
else
  unset DEVELOPER_DIR
fi
export CI=true

say() { printf '==> %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# Prints the command; runs it unless --dry-run was given.
run() {
  printf '+' >&2
  printf ' %q' "$@" >&2
  printf '\n' >&2
  [[ "$DRY_RUN" == 1 ]] || "$@"
}

need() {
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed (see docs/mobile/ios.md)"
  done
}

# The app that shows simulator windows: Simulator up to Xcode 26, DeviceHub from Xcode 27.
simulator_app() {
  local dev="${DEVELOPER_DIR:-}" app
  for app in "$dev/Applications/Simulator.app" "${dev%/Developer}/Applications/DeviceHub.app"; do
    [[ -n "$dev" && -d "$app" ]] && { echo "$app"; return; }
  done
  echo Simulator
}

need_macos() {
  [[ "$(uname -s)" == Darwin ]] || die "iOS builds need a Mac with Xcode"
}

# swift-rs keeps the plugin's Swift entry point exported with llvm-objcopy.
# Without it, release builds made with recent Xcode versions fail to link `init_plugin_native`.
need_rust_ios() {
  rustup target list --installed | grep -qx "$1" || die "run: rustup target add $1"
  rustup component list --installed | grep -q '^llvm-tools' || die "run: rustup component add llvm-tools"
}

valid_bundle_id() {
  [[ "$1" =~ ^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$ ]]
}

valid_team_id() {
  [[ "$1" =~ ^[A-Z0-9]{10}$ ]]
}

# The JSON merged into tauri.conf.json for this build.
# It holds the bundle id, the build number, and the team when there is one.
tauri_config() {
  local ios
  ios="$(printf '"bundleVersion":"%s"' "$IOS_BUILD_NUMBER")"
  [[ -n "$IOS_TEAM_ID" ]] && ios="$ios$(printf ',"developmentTeam":"%s"' "$IOS_TEAM_ID")"
  printf '{"identifier":"%s","bundle":{"iOS":{%s}}}' "$IOS_BUNDLE_ID" "$ios"
}

# The App Store Connect key, as the Tauri CLI and xcodebuild read it.
have_asc_key() {
  [[ -n "${ASC_KEY_ID:-}" && -n "${ASC_ISSUER_ID:-}" && -n "${ASC_KEY_PATH:-}" ]]
}

export_asc_key() {
  if have_asc_key; then
    [[ "$DRY_RUN" == 1 || -f "$ASC_KEY_PATH" ]] || die "ASC_KEY_PATH does not name a file: $ASC_KEY_PATH"
    export APPLE_API_KEY="$ASC_KEY_ID" APPLE_API_ISSUER="$ASC_ISSUER_ID" APPLE_API_KEY_PATH="$ASC_KEY_PATH"
  fi
}

# The Tauri CLI writes the bundle id, team and build number into the Xcode project as it builds.
# Putting the project back afterwards keeps the working tree as it was.
PROTECTED=(omz-app_iOS/Info.plist omz-app.xcodeproj/project.pbxproj omz-app_iOS/omz-app_iOS.entitlements)
KEPT=""
restore_project() {
  [[ -n "$KEPT" ]] || return 0
  local file
  for file in "${PROTECTED[@]}"; do cp "$KEPT/$file" "$IOS_PROJECT/$file"; done
  rm -rf "$KEPT"
}
protect_project() {
  [[ "$DRY_RUN" == 1 ]] && return 0
  KEPT="$(mktemp -d)"
  local file
  for file in "${PROTECTED[@]}"; do
    mkdir -p "$KEPT/$(dirname "$file")"
    cp "$IOS_PROJECT/$file" "$KEPT/$file"
  done
  trap restore_project EXIT
}

install_web_deps() {
  run bun install --cwd "$IOS_APP" --frozen-lockfile
}
