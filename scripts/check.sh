#!/usr/bin/env bash
# The repository gate.
# First case-check, ast-grep and nollm over the whole repository,
# then the Rust workspace in Cargo.toml (app/src-tauri, its plugins and crates/omz-profile).
# The server is TypeScript; its own gate is `bun run typecheck`, `lint`, `test` and `build` in server/ (see AGENTS.md).
#
#   scripts/check.sh [base]      default origin/main
#
# The Rust part runs only when the change since <base> touches Rust
# (app/src-tauri, crates/, Cargo.*, the Rust lint configs),
# so a TypeScript change needs no Rust toolchain.
# OMZ_CHECK_RUST=1 runs it always (CI's Rust job), OMZ_CHECK_RUST=0 never.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
base="${1:-origin/main}"
git rev-parse --verify --quiet "$base^{commit}" >/dev/null || {
  echo "check.sh: no commit $base; pass the branch you started from, as in scripts/check.sh main" >&2
  exit 2
}

# ast-grep from PATH (cargo install ast-grep), or the same release through bunx.
ast_grep() {
  if command -v ast-grep >/dev/null; then ast-grep "$@"; else bunx --package @ast-grep/cli@0.51.3 ast-grep "$@"; fi
}

# nollm needs Node.js 24; with an older Node it runs on Bun. Pinned, so a new release cannot add rules unseen.
NOLLM=nollm@0.9.0
nollm() {
  if node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    npx -y "$NOLLM" "$@"
  else
    bunx --bun "$NOLLM" "$@"
  fi
}

rust_changed() {
  git diff --name-only "$base"...HEAD |
    grep -qE '^(app/src-tauri/|crates/|Cargo\.(toml|lock)$|clippy\.toml$|rustfmt\.toml$|deny\.toml$|rust-toolchain)'
}

scripts/case-check.sh                             # no two paths differ only in letter case (macOS, Windows)
ast_grep scan
nollm --diff "$base"                              # LLM-style comments/prose, changed lines only

case "${OMZ_CHECK_RUST:-auto}" in
  1) ;;
  0) echo "check.sh: Rust skipped (OMZ_CHECK_RUST=0)"; exit 0 ;;
  *) rust_changed || { echo "check.sh: no Rust changed since $base; Rust checks skipped"; exit 0; } ;;
esac
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
cargo nextest run --workspace --all-features
cargo test --doc --workspace
cargo machete
cargo deny check
git diff "$base"...HEAD > /tmp/mutants.diff
cargo mutants --in-diff /tmp/mutants.diff         # any MISSED = a test that tests nothing
