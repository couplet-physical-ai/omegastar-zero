#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
base="${1:-origin/main}"
scratch_dir="${RUNNER_TEMP:-${TMPDIR:-$HOME/.cache/omegastar-zero-ci}}"
if [[ "$scratch_dir" == /tmp || "$scratch_dir" == /tmp/* ]]; then
  scratch_dir="$HOME/.cache/omegastar-zero-ci"
fi
mkdir -p "$scratch_dir"
export TMPDIR="$scratch_dir"
mutants_diff="$scratch_dir/omz-mutants.diff"
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
ast-grep scan
timeout 120 npx -y nollm --diff "$base"        # LLM-style comments/prose, changed lines only
# Forge v0.2.2 does not forward Cargo extensions; keep nextest/mutants on real Cargo in isolated target dirs.
CARGO_TARGET_DIR="$scratch_dir/nextest-target" cargo nextest run --workspace --all-features
cargo test --doc --workspace
cargo machete
cargo deny check
timeout 300 env GIT_TERMINAL_PROMPT=0 git diff "$base"...HEAD > "$mutants_diff"
CARGO_TARGET_DIR="$scratch_dir/mutants-target" cargo mutants --in-diff "$mutants_diff" # any MISSED = a test that tests nothing
