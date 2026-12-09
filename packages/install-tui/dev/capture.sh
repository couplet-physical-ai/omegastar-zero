#!/usr/bin/env bash
# Replays an install against a fresh fake daemon and records the real binary in a pty, with screenshots.
#   dev/capture.sh <binary> <COLSxROWS> <success|failure> <port> <out-dir> <shots> [seconds] [extra record args…]
# Example: dev/capture.sh dist/omzero-tui-aarch64-unknown-linux-gnu 100x30 success 17501 shots "30:pulls,85:waiting" 185
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
bin=$1 size=$2 kind=$3 port=$4 out=$5 shots=$6 seconds=${7:-190}
shift 7 || shift $#
fake="$out/.fake-$port"
mkdir -p "$out" "$fake"
bun dev/fake-daemon.ts --port "$port" --code-port 7443 --kind "$kind" --dir "$fake" >"$fake/daemon.log" 2>&1 &
daemon=$!
trap 'kill $daemon 2>/dev/null || true' EXIT
for _ in $(seq 50); do [[ -f $fake/fake.env ]] && break; sleep 0.1; done
OMZ_TUI_DEMO_FACTS=$(bun -e 'import { DEMO_FACTS } from "./dev/demo"; console.log(JSON.stringify(DEMO_FACTS))') \
  bun dev/record.ts --size "$size" --env "$fake/fake.env" --shots "$shots" --seconds "$seconds" \
  --out "$out" --prefix "$kind-$size" --png "$@" -- "$bin"
