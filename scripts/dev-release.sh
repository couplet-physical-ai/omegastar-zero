#!/usr/bin/env bash
# Builds a release of this checkout for one Linux machine, to try a change in an installed server.
# It writes what a server's updater reads from OMZ_RELEASE_BASE:
# omzero-<triple>.tar.gz (omzero and the web app), SHA256SUMS and update.json.
#
#   scripts/dev-release.sh <out dir> [--above <server URL or version>] [--version <semver>] [--target x86_64|aarch64]
#
# The version is the next patch with a -dev suffix and the time, such as 0.3.1-dev.20261220T0750Z.
# The patch is the one after the checkout's version, or after the server's with --above, so the server takes it as newer.
# server/package.json and app/package.json carry the version during the build and get their own back afterwards.
# Then it prints the commands that install it on the server.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
root="$PWD"

usage() {
  echo "usage: scripts/dev-release.sh <out dir> [--above <server URL or version>] [--version <semver>] [--target x86_64|aarch64]" >&2
  exit 2
}

out="" version="" above="" arch="$(uname -m)"
while (($#)); do
  case "$1" in
    --version) version="${2:?--version needs a value}"; shift 2 ;;
    --above) above="${2:?--above needs a server URL or a version}"; shift 2 ;;
    --target) arch="${2:?--target needs a value}"; shift 2 ;;
    -h|--help) usage ;;
    -*) echo "dev-release: unknown option $1" >&2; usage ;;
    *) [[ -z "$out" ]] || usage; out="$1"; shift ;;
  esac
done
[[ -n "$out" ]] || usage
case "$arch" in
  x86_64|amd64) bun_target=bun-linux-x64 triple=x86_64-unknown-linux-gnu ;;
  aarch64|arm64) bun_target=bun-linux-arm64 triple=aarch64-unknown-linux-gnu ;;
  *) echo "dev-release: no Linux release for $arch; pass --target x86_64 or aarch64" >&2; exit 2 ;;
esac

current=$(bun -e 'console.log(require("./server/package.json").version)')
if [[ "$above" == https://* || "$above" == http://* ]]; then
  # The server's own version, from /healthz. Its certificate is usually self-signed, as on a fresh install.
  served=$(curl -sk --max-time 10 "${above%/}/healthz" | bun -e 'console.log(JSON.parse(await Bun.stdin.text()).version ?? "")' 2>/dev/null || true)
  [[ -n "$served" ]] || { echo "dev-release: no version from ${above%/}/healthz" >&2; exit 1; }
  echo "dev-release: the server runs $served" >&2
  above="$served"
fi
if [[ -n "$above" ]]; then
  [[ "$above" =~ ^[0-9]+\.[0-9]+\.[0-9]+ ]] || { echo "dev-release: $above is no version" >&2; exit 2; }
  current=$(bun -e '
    const base = (v) => v.split(/[-+]/)[0].split(".").map(Number);
    const [a, b] = [base(process.argv[1]), base(process.argv[2])];
    const later = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
    console.log((later >= 0 ? a : b).join("."));
  ' "$current" "$above")
fi
if [[ -z "$version" ]]; then
  version=$(bun -e '
    const [major, minor, patch] = process.argv[1].split("-")[0].split(".").map(Number);
    const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13) + "Z";
    console.log(`${major}.${minor}.${patch + 1}-dev.${stamp}`);
  ' "$current")
fi
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]] || { echo "dev-release: $version is no version" >&2; exit 2; }

mkdir -p "$out"
out=$(cd "$out" && pwd)
work=$(mktemp -d)
saved="$work/saved"
mkdir -p "$saved"
cp server/package.json "$saved/server.json"
cp app/package.json "$saved/app.json"
restore() {
  cp "$saved/server.json" server/package.json
  cp "$saved/app.json" app/package.json
  rm -rf "$work"
}
trap restore EXIT
# Stopped with Ctrl-C or kill, the EXIT trap still puts the package.json files back.
trap 'exit 130' INT TERM

set_version() {
  bun -e '
    const fs = require("node:fs");
    const [file, version] = process.argv.slice(1);
    const text = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, text.replace(/"version": "[^"]*"/, `"version": "${version}"`));
  ' "$1" "$version"
}
set_version server/package.json
set_version app/package.json

echo "dev-release: omzero $version for $triple"
(cd server && bun install --frozen-lockfile >/dev/null && bun build/compile.ts --target "$bun_target" --outdir "$work/bin")
# Vite runs on Bun here, so the build does not depend on the machine's Node.js.
(cd app && bun install --frozen-lockfile >/dev/null && bun --bun run build)

stage="$work/stage"
mkdir -p "$stage"
cp "$work/bin/bin-$triple/omzero" "$stage/omzero"
chmod 0755 "$stage/omzero"
cp -R app/dist "$stage/web"
tar -czf "$out/omzero-$triple.tar.gz" -C "$stage" omzero web
(cd "$out" && sha256sum "omzero-$triple.tar.gz" > SHA256SUMS)
printf '{"version": "%s", "min_from": null, "manual": false, "notes_url": null}\n' "$version" > "$out/update.json"

dropin=/etc/systemd/system/omegastar-zero.service.d/50-dev-release.conf
if [[ -e "$dropin" ]]; then
  keep="  sudo cp $dropin $dropin.before      # this server has one already: keep it
"
  back="To go back: put $dropin.before back as $dropin, run daemon-reload and restart,"
else
  keep=""
  back="To go back: remove that file, run daemon-reload and restart,"
fi

cat <<EOF

dev-release: $out holds omzero $version.
On the server (copy the directory there first when you built it elsewhere):

$keep  sudo mkdir -p /etc/systemd/system/omegastar-zero.service.d
  printf '[Service]\\nEnvironment=OMZ_RELEASE_BASE=file://$out\\n' | sudo tee /etc/systemd/system/omegastar-zero.service.d/50-dev-release.conf
  sudo systemctl daemon-reload && sudo systemctl restart omegastar-zero
  sudo omzero server update apply --version $version      # or, off the server, with an admin profile

$back then roll back by hand as docs/admin/updates.md shows.
EOF
