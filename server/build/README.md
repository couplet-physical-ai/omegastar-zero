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

- Every machine builds all targets. Bun downloads a foreign target's runtime once. The build has a 15-minute cap.
- `x86_64` uses Bun's baseline runtime without AVX2. The binary runs on every CPU supported by the Rust build,
  including virtual machines with a generic CPU model.
- `--minify-syntax` and `--minify-whitespace` minify syntax and whitespace. Identifiers keep their names for stack
  traces and `constructor.name`.
- `--splitting` builds one chunk per lazily loaded part. `--bytecode` compiles the chunks to bytecode.
  `--format=esm` keeps splitting and top-level await in ESM.
- `--sourcemap=linked` embeds the map. Stack traces show source lines.
  Each chunk's side `.map` file is deleted from `bin-<triple>/`. The directory holds only `omzero`.
- `--no-compile-autoload-dotenv` and `--no-compile-autoload-bunfig` stop the daemon reading `.env` or `bunfig.toml`
  from its working directory.
- The version comes from `server/package.json` through `src/core/version.ts`. No value is passed with `--define`.
- Every binary embeds the migrations, including `CREATE TABLE omz.audit_log`.
  The build-machine binary runs `--version` and must print `omzero <version>`.
  It also runs `serve` with a throwaway setup-mode config until `/healthz` answers 200.
- The compiled `--version` starts in about 8 ms, and `people --help` starts in about 30 ms.
  Earlier builds took about 215 ms and 265 ms, respectively. Bytecode adds about 16 MiB to the binary.
- `--entry <file>` builds another entry point to test the pipeline.
- A binary is kept when its inputs did not change since it was built and checked: a no-change build takes
  about 0.05 s instead of about 3.5 s. The inputs are the sources (tests left out), `contract/`, the package files,
  `tsconfig.json`, `compile.ts`, Bun's version, the target and the entry. Their hash sits next to the binary
  in `omzero.inputs`. A replaced binary is built again. `--force` always builds and checks.

## package.ts

```sh
bun server/build/package.ts --bin-dir artifacts --web artifacts/web/omegastar-zero-web.tar.gz --tui artifacts/tui --out release
```

- `--bin-dir` selects the directory holding `bin-<triple>/omzero`. It defaults to `dist/`, where `compile.ts` writes.
  Missing Linux binaries fail. Missing macOS binaries are skipped.
- `--web` accepts `omegastar-zero-web.tar.gz` from `scripts/web-build.sh`.
  The default path is `dist/omegastar-zero-web.tar.gz`. It also accepts a directory with the built app.
- `--tui` selects a directory with `omzero-tui-<triple>` or `omzero-tui-<arch>`.
  When supplied, every Linux tarball must get one.
- `--out`: default `dist/release/`.

Linux tarballs hold `omzero` with mode 0755, `web/`, and `omzero-tui` with mode 0755 when `--tui` is supplied.
Linux entries appear as `omzero`, `web/`, and `omzero-tui`. macOS tarballs hold only `omzero`.
`tar -czf <out> -C <stage> omzero web omzero-tui` writes the archive.
Installers and self-updaters from earlier releases continue to unpack it unchanged.

## release.yml

The release workflow is `.github/workflows/release.yml`.
It runs `omzero --version` and `omzero version` on built Linux and macOS binaries.

## macOS signing

Bun adds an ad-hoc signature to `bun build --compile --target=bun-darwin-arm64` output.
Linux cross-compiles receive the signature too.
The Mach-O contains `LC_CODE_SIGNATURE` with a SuperBlob `0xfade0cc0`.
Apple silicon runs the binary without a separate `codesign -s -` step.
Released binaries carry the ad-hoc signature.

## Blocking workers

`runBlocking` in `src/core/blocking.ts` uses a tinypool worker pool.
tinypool starts every worker from `entry/worker.js` beside the main bundle.

`src/entry/worker.ts` is a second entrypoint in every build. It holds tinypool's worker.
The file re-exports tasks from `src/core/blocking-worker.ts`.

The build pins `--root=src`, placing the worker at `/$bunfs/root/entry/worker.js` inside the binary.
tinypool looks for the worker at `/$bunfs/root/entry/worker.js`.
A module adds CPU-heavy tasks with one line in `src/blocking-tasks.ts`.

## Tests: one process per module

`bun run test` runs `build/test.ts`. The runner starts one `bun test` process for each module path.
Several groups can run at once. Per-module processes isolate statics ported from `OnceLock` and `Lazy`, like Rust's
per-crate test binaries.

Test groups include `src/core`, `src/server`, `src/cli`, each `src/lib/*`, and each `src/modules/*`.
MCP tests run in each module group. `src/main.test.ts` runs as its own group.

The `tests/parity` suite runs from the repository root with `bun test tests/parity`.
Branches without `tests/parity` omit the parity group. CI's `server` job runs `bun run test`.

`bun run test docs lib/update` runs selected groups.
Arguments after `--` go to every `bun test`.
For example, `bun run test core -- -t uuid` forwards `-t uuid`.

`--max-concurrency N` defaults to the CPU count. `--group-timeout SECONDS` defaults to 1800.
The exit status is non-zero if any group fails. Failed group output follows the summary.
Leaks between test files stay with their module to fix. Production code gets no test-only resets.
