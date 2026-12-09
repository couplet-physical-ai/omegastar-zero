# Contributing

Thanks for helping. Small, focused pull requests get merged fastest.

## Sign your commits

Every commit needs a Developer Certificate of Origin sign-off. Commit with `git commit -s`, which adds a `Signed-off-by:` line with your name and email. The sign-off states that you wrote the change or have the right to submit it under the project's license. The full text is at <https://developercertificate.org>.

## Before you open a pull request

1. Read [AGENTS.md](AGENTS.md) for the layout and the module contract, and [RUST-RULES.md](RUST-RULES.md) for the Rust rules.
2. Commit your work, then run `scripts/check.sh origin/main`. It runs the formatter, the lints, the tests and mutation testing on your diff.
3. Run `scripts/scrub-check.sh`.
4. If you changed the app, run `bun run typecheck`, `bun run lint`, `bun run test` and `bun run build` in `app/`.

CI runs the same checks on every pull request.

## Tests that need PostgreSQL

Set `OMZ_TEST_DATABASE_URL` to a PostgreSQL server you run natively, with a user that may create databases. For example, `postgres://postgres@127.0.0.1:5432/postgres`. The tests create and drop databases of their own.

## License

By contributing you agree that your work is released under the [Apache-2.0 license](LICENSE).
