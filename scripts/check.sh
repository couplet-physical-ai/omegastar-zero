#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
base="${1:-origin/main}"
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
ast-grep scan
npx -y nollm --diff "$base"                       # LLM-style comments/prose, changed lines only
cargo nextest run --workspace --all-features
cargo test --doc --workspace
cargo machete
cargo deny check
git diff "$base"...HEAD > /tmp/mutants.diff
cargo mutants --in-diff /tmp/mutants.diff         # any MISSED = a test that tests nothing
