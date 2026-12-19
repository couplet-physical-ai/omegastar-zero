# Rust anti-slop setup and rules

Binding for every Rust crate in this repository: the Tauri shell `app/src-tauri`, its plugins and `crates/omz-profile`.
The server is TypeScript in `server/` and has its own gate (see AGENTS.md).
Do the setup once per machine and follow the rules always.

## Install (once per machine)

```bash
rustup component add clippy rustfmt
cargo install --locked cargo-nextest cargo-mutants cargo-deny cargo-machete
brew install ast-grep          # or: cargo install --locked ast-grep
# nollm needs Node 24+; runs via npx, nothing to install
```

## 1. Setup (already applied in this repo)

Workspace root `Cargo.toml` (single crate: use `[lints.rust]` / `[lints.clippy]` instead;
workspace members add `[lints] workspace = true`):

```toml
[workspace.package]
edition = "2024"
rust-version = "1.85"

[workspace.lints.rust]
unsafe_code = "forbid"
unused_qualifications = "warn"          # no crate::a::B when B is imported
unreachable_pub = "warn"
missing_debug_implementations = "warn"
let_underscore_drop = "warn"
rust_2018_idioms = { level = "warn", priority = -1 }

[workspace.lints.clippy]
all = { level = "warn", priority = -1 }
pedantic = { level = "warn", priority = -1 }

# no panics in real code
unwrap_used = "warn"
expect_used = "warn"
panic = "warn"
todo = "warn"
unimplemented = "warn"
unreachable = "warn"
indexing_slicing = "warn"
get_unwrap = "warn"
string_slice = "warn"
panic_in_result_fn = "warn"
unwrap_in_result = "warn"
exit = "warn"

# no silencing / swallowing
allow_attributes = "warn"                # must use #[expect], which fails once unneeded
allow_attributes_without_reason = "warn"
let_underscore_must_use = "warn"
unused_result_ok = "warn"                # no `.ok();` to hide errors
map_err_ignore = "warn"                  # no `.map_err(|_| ...)` dropping the cause
wildcard_enum_match_arm = "warn"         # no `_ =>` hiding new variants

# slop shapes
redundant_clone = "warn"
clone_on_ref_ptr = "warn"
rc_buffer = "warn"
fn_params_excessive_bools = "warn"
struct_excessive_bools = "warn"
too_many_lines = "warn"
cognitive_complexity = "warn"
absolute_paths = "warn"                  # no std::collections::HashMap::new() inline
wildcard_imports = "warn"
string_add = "warn"
as_conversions = "warn"
tests_outside_test_module = "warn"
dbg_macro = "warn"
print_stdout = "warn"                    # drop these two for CLI binaries
print_stderr = "warn"

# pedantic noise
module_name_repetitions = "allow"
must_use_candidate = "allow"
missing_errors_doc = "allow"             # set "warn" for published libraries
missing_panics_doc = "allow"
```

`clippy.toml` next to it:

```toml
allow-unwrap-in-tests = true
allow-expect-in-tests = true
allow-panic-in-tests = true
allow-indexing-slicing-in-tests = true
allow-print-in-tests = true
max-fn-params-bools = 0
too-many-lines-threshold = 80
cognitive-complexity-threshold = 15
too-many-arguments-threshold = 5
absolute-paths-max-segments = 2
```

ast-grep rules are vendored in `.ast-grep/rules/` (never fetched at check time), from
<https://github.com/joshuadavidthomas/ast-grep-rules>:

```bash
git clone --depth 1 https://github.com/joshuadavidthomas/ast-grep-rules /tmp/agr
mkdir -p .ast-grep/rules
for r in common-no-code-barricade rust-no-panicking-fallback rust-no-panicking-let-else \
  rust-no-panicking-match-arm rust-no-dropped-error-source rust-no-string-error-variant \
  rust-require-thiserror-error-enum rust-no-anyhow-in-public-api \
  rust-no-trivial-whitespace-helper rust-no-deny-warnings; do
  cp /tmp/agr/rules/$r.yml .ast-grep/rules/
done
printf 'ruleDirs:\n  - .ast-grep/rules\n' > sgconfig.yml
```

`scripts/check.sh` is the pre-commit hook and the CI step:

```bash
#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
base="${1:-origin/main}"
cargo fmt --all --check
cargo clippy --workspace --all-targets --all-features -- -D warnings
ast-grep scan crates app/src-tauri
npx -y nollm --diff "$base" crates app/src-tauri  # LLM-style comments/prose, changed lines only
cargo nextest run --workspace --all-features
cargo test --doc --workspace
cargo machete
cargo deny check
git diff "$base"...HEAD > /tmp/mutants.diff
cargo mutants --in-diff /tmp/mutants.diff         # any MISSED = a test that tests nothing
```

## 2. Rules: do

- Run `scripts/check.sh` before you say done. Paste its last lines in your summary. If you
  didn't run it, say "not verified". Never say "tests pass" without output to show.
- Keep the diff minimal. Delete before you add. After finishing, reread your own diff once
  and remove: narrating comments, extra clones, duplicated helpers, unused params, dead code.
- Errors: `thiserror` enums in library code, with `#[source]`/`#[from]` keeping the cause.
  `anyhow` only in `main`/bin glue. Propagate with `?`.
- Types over checks: newtypes for ids and units, enums instead of bools, parse and
  validate once at the I/O boundary, then pass typed values inward.
- `use` imports at the top; short names in the body.
- Small functions (<80 lines), small modules, one job each. Follow existing patterns in
  the repo before inventing a new one.
- If a lint is genuinely wrong at one site: `#[expect(clippy::x, reason = "<real reason>")]`
  on the smallest item, and list it in your summary.

## 3. Rules: do not

**Comments**
- No comments by default. Code should read on its own.
- Allowed: a short *why* (non-obvious decision, invariant, workaround with a link), and
  short `///` docs on pub items saying what it guarantees or when it errors.
- Never: comments narrating what the next line does, "// Step 1", section banners
  (`// ======`), commented-out code, TODO without an issue link, doc comments restating the name,
  changelog-style comments ("now uses X instead of Y").

**Tests**
- Every test must fail if the behavior it covers breaks. cargo-mutants MISSED = fix the test.
- Test behavior through the public API. No tests of getters, constants, defaults,
  derives, or that a mock was called.
- No test that re-implements the function to compute the expected value.
- Never weaken, delete, `#[ignore]`, or rewrite an assertion to match buggy output to
  get green. If a test is wrong, say why in the summary.
- Prefer table-driven cases and `proptest` for parsers and math; one clear assert per case.
- Tests live in `#[cfg(test)] mod tests` or `tests/`; no test helpers in production code.

**Code**
- No `unwrap`/`expect`/`panic!`/indexing in non-test code; no `unsafe`.
- No `.clone()` to get past the borrow checker; restructure ownership instead.
- No `String`/`Box<dyn Error>` error types, no `.ok()`/`let _ =` on Results, no
  `map_err(|_| ...)`.
- No speculative generality: no trait with one impl, no builder for 2 fields, no config
  option or feature flag nobody asked for, no wrapper fn that just calls another fn.
- No new dependency without saying why; `cargo machete` must stay clean.
- No `println!`/`dbg!` left in library code.

**Process**
- Never edit `[lints]`, `clippy.toml`, `sgconfig.yml`, `.ast-grep/`, nollm config, or
  `check.sh` to make a check pass. Never `--no-verify`. Never add `#[allow]`.
- If the same lint or test keeps failing after 3 real attempts, stop and report the exact
  error and what you tried, instead of looping or working around the gate.
