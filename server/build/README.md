# Building and packing `omzero`

Two scripts replace the Rust release build. Both run with Bun 1.4.3 from `server/`.

| Script | Does |
|---|---|
| `bun build/compile.ts` | `bun build --compile` of `src/main.ts` into `dist/bin-<rust triple>/omzero` for every release target |
| `bun build/package.ts` | Packs `omzero-<rust triple>.tar.gz` exactly as the release workflow's `Assemble assets` loop did |

## compile.ts

```sh
cd server
bun install --frozen-lockfile
bun build/compile.ts                                  # all three targets into ../dist/bin-<triple>/omzero
bun build/compile.ts --target bun-linux-arm64         # one target (a Bun target or a Rust triple); repeatable
bun build/compile.ts --release v0.3.0 --outdir /tmp/x # fail unless server/package.json is 0.3.0
```

| Bun target | Runtime compiled in | Rust triple (asset name) |
|---|---|---|
| `bun-linux-x64` | `bun-linux-x64-baseline` | `x86_64-unknown-linux-gnu` |
| `bun-linux-arm64` | `bun-linux-arm64` | `aarch64-unknown-linux-gnu` |
| `bun-darwin-arm64` | `bun-darwin-arm64` | `aarch64-apple-darwin` |

- Any machine builds every target; Bun downloads a foreign target's runtime once (the build is capped at 15 minutes).
- x86_64 uses Bun's baseline runtime (no AVX2), so the binary runs on every CPU the Rust build ran on,
  including virtual machines with a generic CPU model.
- Flags: `--minify-syntax --minify-whitespace` (identifiers keep their names for stack traces and
  `constructor.name`), `--sourcemap=linked` (the map is embedded; stack traces show source lines; the side
  `.map` file is deleted), `--no-compile-autoload-dotenv --no-compile-autoload-bunfig` (the daemon never reads a
  `.env` or `bunfig.toml` from its working directory).
- The version is `server/package.json`'s, bundled through `src/core/version.ts`; nothing is passed with `--define`.
- Each binary must embed the migrations (`CREATE TABLE omz.audit_log`); the one for the build machine also runs
  `--version` and must print `omzero <version>`.
- `--entry <file>` builds another entry point, to test the pipeline.

## package.ts

```sh
bun server/build/package.ts --bin-dir artifacts --web artifacts/web/omegastar-zero-web.tar.gz --tui artifacts/tui --out release
```

- `--bin-dir`: holds `bin-<triple>/omzero` (default `dist/`, where compile.ts writes). A missing Linux binary
  fails; a missing macOS binary is skipped.
- `--web`: `omegastar-zero-web.tar.gz` from `scripts/web-build.sh` (default `dist/omegastar-zero-web.tar.gz`) or a
  directory with the built app.
- `--tui`: a directory with `omzero-tui-<triple>` or `omzero-tui-<arch>`; when given, every Linux tarball must
  get one.
- `--out`: default `dist/release/`.

Linux tarballs hold `omzero` (0755), `web/` and `omzero-tui` (0755), in that order; the macOS tarball holds only
`omzero`. The archive is written with `tar -czf <out> -C <stage> omzero web omzero-tui`, the same command as before,
so installers and the self-updater of earlier releases unpack it unchanged.

## release.yml

Paste these in place of the Rust steps. Everything not named here stays.

1. Replace the `linux` job (its name stays, so the `release` job's `needs` and `if` do not change):

   ```yaml
     linux:
       name: omzero binaries
       runs-on: ubuntu-24.04
       timeout-minutes: 30
       steps:
         - uses: actions/checkout@v4
         - uses: oven-sh/setup-bun@v2
           with:
             bun-version: 1.4.3
         - run: bun install --frozen-lockfile
           working-directory: server
         - name: Compile omzero (the tag must match server/package.json)
           working-directory: server
           run: |
             if [ "$GITHUB_EVENT_NAME" = push ]; then
               bun build/compile.ts --release "$GITHUB_REF_NAME"
             else
               bun build/compile.ts
             fi
         - uses: actions/upload-artifact@v4
           with:
             name: bin-x86_64-unknown-linux-gnu
             path: dist/bin-x86_64-unknown-linux-gnu/omzero
             if-no-files-found: error
         - uses: actions/upload-artifact@v4
           with:
             name: bin-aarch64-unknown-linux-gnu
             path: dist/bin-aarch64-unknown-linux-gnu/omzero
             if-no-files-found: error
         - uses: actions/upload-artifact@v4
           with:
             name: bin-aarch64-apple-darwin
             path: dist/bin-aarch64-apple-darwin/omzero
             if-no-files-found: error
   ```

   The macOS binary is cross-compiled here on every run, so its tarball is in every release. The old
   `Tag matches the crate version` step is the `--release` check.

2. In the `macos` job, delete `cargo build --release --locked -p omzero --target ...` and the
   `actions/upload-artifact` step named `bin-${{ matrix.target }}`. Keep `rustup target add`, the cache and
   everything from `oven-sh/setup-bun` on: the desktop app still builds with Tauri.

3. In the `release` job, add before `Assemble assets`:

   ```yaml
         - uses: oven-sh/setup-bun@v2
           with:
             bun-version: 1.4.3
   ```

   and in `Assemble assets` replace the lines from `mkdir -p release web-stage` through the end of the `for`
   loop (`done`) with:

   ```bash
          mkdir -p release
          tui=()
          if [ -f packages/install-tui/build.sh ]; then tui=(--tui artifacts/tui); fi
          bun server/build/package.ts --bin-dir artifacts --web artifacts/web/omegastar-zero-web.tar.gz "${tui[@]}" --out release
   ```

   package.ts needs no `bun install`: it only uses Bun and `tar`.

4. In `Installer runs the release binary`, compare against the package version instead of the crate's:

   ```bash
          [ "$got" = "omzero $(jq -r .version server/package.json)" ]
   ```

`scripts/release.sh` must also set the version in `server/package.json` (add it to `json_files`), or the
`--release` check fails on the tag.

## macOS signing

`bun build --compile --target=bun-darwin-arm64` writes an ad-hoc code signature itself, also when it
cross-compiles on Linux: the Mach-O carries `LC_CODE_SIGNATURE` with a SuperBlob (`0xfade0cc0`), so the
binary starts on Apple silicon without a separate `codesign -s -` step. The release's macOS job may still
re-sign with the Developer ID certificate as it does for the desktop app; that replaces the ad-hoc signature.

## Blocking workers

`src/core/blocking-worker.ts` is a second entrypoint of every build (the `runBlocking` pool's Worker). The
build pins `--root=src`, so the worker lands at `/$bunfs/root/core/blocking-worker.js` inside the binary, where
`core/blocking.ts` looks for it. A module adds its CPU-heavy tasks with one line in `src/blocking-tasks.ts`.

## Tests: one process per module

`bun run test` runs `build/test.ts`: one `bun test` process per module path, several at once, like Rust running
each crate's tests in a binary of its own (statics ported from `OnceLock`/`Lazy` never leak between modules).
Groups: `src/core`, `src/server`, `src/cli`, each `src/lib/*`, each `src/modules/*` (MCP included),
`src/main.test.ts`, and the repository's `tests/parity` suite (run from the repository root as `bun test tests/parity`;
left out on a branch without it). CI's `server` job runs `bun run test`. `bun run test docs lib/update` runs some groups; arguments after `--` go to every `bun test`
(`bun run test core -- -t uuid`). `--max-concurrency N` (default: the CPU count) and `--group-timeout SECONDS`
(default 1800). The exit status is non-zero when any group fails; the output of failed groups follows the summary.
Leaks between test files of one module stay that module's to fix; production code gets no test-only resets.
