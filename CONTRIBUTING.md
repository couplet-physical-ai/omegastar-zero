# Contributing

Thanks for helping. Small, focused pull requests get merged fastest.

## Sign your commits

Every commit needs a Developer Certificate of Origin sign-off. Commit with `git commit -s`, which adds a `Signed-off-by:` line with your name and email. The sign-off states that you wrote the change or have the right to submit it under the project's license. The full text is at <https://developercertificate.org>.

## Before you open a pull request

1. Read [AGENTS.md](AGENTS.md) for the layout and the module contract, and [RUST-RULES.md](RUST-RULES.md) if you change the Rust in `app/src-tauri` or `crates/omz-profile`.
2. If you changed the server, run `bun run typecheck`, `bun run lint`, `bun run test` and `bun run build` in `server/`.
3. If you changed the app, run the same four in `app/`.
4. Commit your work, then run `scripts/check.sh origin/main` (or the branch you started from). It runs the case check, the ast-grep rules and nollm on your diff, and, when you changed Rust, the Rust formatter, lints, tests and mutation testing.
5. Run `scripts/scrub-check.sh`.

CI runs the same checks on every pull request.

## Tests that need PostgreSQL

Set `OMZ_TEST_DATABASE_URL` to a PostgreSQL server you run natively, with a user that may create databases. For example, `postgres://postgres@127.0.0.1:5432/postgres`. The tests create and drop databases of their own.

## Releases

Pushing a tag `vX.Y.Z` runs `.github/workflows/release.yml`, which builds every asset and publishes the GitHub release. The tag must match the versions in `server/package.json`, `app/package.json`, `tauri.conf.json`, both `Cargo.toml` files and `Cargo.lock`, which `scripts/release.sh` sets. A tag such as `v1.2.3-rc.1` is a prerelease. A manual run (`workflow_dispatch`) builds the same assets as a workflow artifact and publishes nothing.

After a release is published, `scripts/check-published.sh vX.Y.Z` reads it as servers and desktop apps find it, and fails on anything that would stop an update.

`scripts/build-release-dir.sh <out-dir> [version]` builds a release's server assets from the working tree with the workflow's steps, without git. Point a box at the directory with `OMZ_RELEASE_BASE` ([docs/admin/updates.md](docs/admin/updates.md)) to update it to an unreleased change, such as an added server module.

The desktop app updates itself from the latest release's `latest.json`, a signed manifest the workflow writes next to `Omegastar-Zero_aarch64.app.tar.gz`. Signing uses a Tauri updater key whose public half is `plugins.updater.pubkey` in `app/src-tauri/tauri.conf.json`. Maintainers keep the private half as two repository secrets:

- `TAURI_SIGNING_PRIVATE_KEY`: the private key file's contents (`bunx tauri signer generate -w updater.key` makes a pair).
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`: its password.

Without those secrets the workflow still builds the dmg and skips the updater files and `latest.json`. A fork that ships its own app generates its own pair and replaces the public key and the `endpoints` URL in `tauri.conf.json`.

Servers update themselves from the latest release (Settings › Server › Updates, [docs/admin/updates.md](docs/admin/updates.md)). Every release carries `update.json`, which `scripts/release.sh` writes to `deploy/update.json` and the workflow publishes:

```json
{"version": "0.2.4", "min_from": null, "manual": false, "notes_url": "https://github.com/couplet-physical-ai/omegastar-zero/releases/tag/v0.2.4"}
```

Release with `scripts/release.sh vX.Y.Z --manual` when servers must not update in place (a migration that needs a person, a new K3s requirement); admins then see why and run the installer. `--min-from A.B.C` lets only servers on A.B.C or newer update in place. A line `manual_upgrade` on its own in the release notes has the same effect as `--manual`.

## License

By contributing you agree that your work is released under the [Apache-2.0 license](LICENSE).
