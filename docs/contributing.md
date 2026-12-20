# Contributing

Small, focused pull requests get merged fastest. The repository is at <https://github.com/couplet-physical-ai/omegastar-zero> under the Apache-2.0 license.

## Before you start

Read these three files in the repository root. They are short and binding.

- [AGENTS.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/AGENTS.md): the layout, the module contract, the database rules and the migration ranges. People and coding agents follow the same rules.
- [RUST-RULES.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/RUST-RULES.md): the rules and the lint setup for the Rust in the desktop shell (`app/src-tauri` and `crates/omz-profile`). Only for Rust changes.
- [CONTRIBUTING.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/CONTRIBUTING.md): this page in short.

## Tools

For the server, the app and the packages you need [Bun](https://bun.sh) 1.4.3 and a native PostgreSQL 14 or newer for the database tests. Do not run PostgreSQL in a container for tests. The app's `bun run build` runs Vite on Node.js 22 or newer. Ubuntu's own `nodejs` package is too old; take Node.js from [nodejs.org](https://nodejs.org) or a version manager. Plugins made with `create-module` run Vite on Bun and need no Node.js. `scripts/check.sh` fetches nollm, and ast-grep when it is not installed, through `bunx`.

Only for a change to the Rust in the desktop shell (`app/src-tauri`, `crates/omz-profile`), add the Rust toolchain and its checkers:

```sh
rustup component add clippy rustfmt
cargo install --locked cargo-nextest cargo-mutants cargo-deny cargo-machete ast-grep
```

## The rules in brief

- The server is strict TypeScript, checked by `tsc --noEmit` and oxlint. Every import names its `.ts` file, and every dependency is pinned to an exact version.
- Use a maintained library or a Bun, Node or Web API built-in before you write a parser, codec or protocol of your own.
- Handlers throw `OmzError`. SQL is text with `$1` binds through `sql.unsafe(text, params)`, never values pasted into it.
- Never edit the lint configs or `scripts/check.sh` to make code pass.
- No comments that narrate what the code does.
- Tests test real behavior.
- In the Rust, lints are strict and every warning fails the build: Clippy's `pedantic` group plus rules against panics, against silencing and against common sloppy shapes. When a lint is truly wrong for one item, put `#[expect(lint, reason = "…")]` on that item. Mutation testing runs on every Rust diff, and a surviving mutant means a test is missing.

## The gate

Commit first, then run what your change touched:

```sh
cd server && bun run typecheck && bun run lint && bun run test && bun run build
cd app && bun run typecheck && bun run lint && bun run test && bun run build
scripts/check.sh origin/main
scripts/scrub-check.sh
```

`bun run test` in `server/` runs one `bun test` process per module; `bun run test docs` runs one. `scripts/check.sh` runs the case check, the ast-grep rules and `nollm` on the changed lines. When your change touches Rust, it then runs `cargo fmt --check`, `cargo clippy -D warnings`, `cargo nextest`, doc tests, `cargo machete`, `cargo deny check` and `cargo mutants` on your diff. Paste the last lines of each in your pull request.

`scripts/scrub-check.sh` keeps the repository free of names, hosts and identifiers tied to any particular organization. It checks every tracked file against a hashed denylist.

For the docs site:

```sh
uvx --with mkdocs-material mkdocs build --strict
```

## Database tests

Set `OMZ_TEST_DATABASE_URL` to a native PostgreSQL server with a user that may create databases:

```sh
export OMZ_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
```

Each test creates its own database and drops it at the end. Without the variable, those tests return early and pass, and write `skipped:` on stderr. The tests of a module made with `create-module` fail instead when `OMZ_GATE=1` is set.

A full `bun run test` makes several hundred databases. On a server that holds nothing but test data, turn `fsync` off, as CI does:

```sh
sudo -u postgres psql -c "ALTER SYSTEM SET fsync = off" -c "SELECT pg_reload_conf()"
```

With `fsync` on, a checkpoint syncs the files of every new database, which can take a minute. A test whose code drops a database waits for that checkpoint and runs out of time. Never turn `fsync` off on a server with data you keep.

## Sign your commits (DCO)

Every commit needs a [Developer Certificate of Origin](https://developercertificate.org) sign-off. Commit with `git commit -s`, which adds a `Signed-off-by:` line with your name and email. The sign-off states that you wrote the change or have the right to submit it under the project's license.

## Shared files

Some files are touched by every new module. Change them with one-line additions only, so parallel work rebases cleanly:

- `server/src/server/modules.ts`, the imports and the list in `all()`
- `app/src/modules/registry.ts`
- the migration range table in `AGENTS.md`

## Changing a contract

The wire formats shared by the app, the CLI and the server live in `contract/`: the pairing code, the profile file, the setup API, the error shape and mentions. Change a contract in the same pull request as the code that implements it.
