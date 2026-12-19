#!/usr/bin/env bash
# The repository gate: ast-grep and nollm over the whole repository, then the Rust workspace in Cargo.toml
# (app/src-tauri, its plugins and crates/omz-profile). The server is TypeScript; its own gate is `bun run typecheck`,
# `lint`, `test` and `build` in server/ (see AGENTS.md).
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
