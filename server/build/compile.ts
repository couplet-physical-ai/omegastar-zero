//! Builds the `omzero` executable for each release target with `bun build --compile`.
//!
//! Usage: bun build/compile.ts [--target <name>]... [--outdir <dir>] [--release <x.y.z>] [--entry <file>] [--force]
//!
//! Each target writes to `<outdir>/bin-<rust triple>/omzero`.
//! The release workflow uses `build/package.ts` to pack target outputs.
//!
//! `--target` accepts a Bun target such as `bun-linux-x64` or a Rust triple such as `x86_64-unknown-linux-gnu`.
//! Repeat `--target` to build selected targets. Without it, the build includes every target.
//!
//! `--outdir` defaults to the repository's `dist/`.
//! `--release` requires a matching version in `server/package.json`.
//! The binary prints the version from `server/package.json`.
//! `--entry` replaces `src/main.ts` to test the build pipeline.
//!
//! Every binary is checked for embedded migrations. The binary for this machine also runs `--version`.
//! When built from `src/main.ts`, it starts `serve` with a throwaway setup-mode config until `/healthz` answers 200.
//!
//! A binary whose inputs did not change since it was built and checked is kept as it is.
//! The inputs are the sources (tests left out), the wire contracts, the package files, this script, Bun's version,
//! the target and the entry. Their hash is stored next to the binary. `--force` builds and checks again anyway.

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import pkg from "../package.json" with { type: "json" };

/// Release target metadata includes the Bun target, compiled runtime, and Rust triple used in asset names.
/// The x86_64 baseline runtime omits AVX2 and runs on every CPU supported by the Rust build.
/// Supported CPUs include virtual machines with a generic CPU model.
export const TARGETS = [
  { bun: "bun-linux-x64", runtime: "bun-linux-x64-baseline", triple: "x86_64-unknown-linux-gnu", platform: "linux", arch: "x64" },
  { bun: "bun-linux-arm64", runtime: "bun-linux-arm64", triple: "aarch64-unknown-linux-gnu", platform: "linux", arch: "arm64" },
  { bun: "bun-darwin-arm64", runtime: "bun-darwin-arm64", triple: "aarch64-apple-darwin", platform: "darwin", arch: "arm64" },
] as const;

export type Target = (typeof TARGETS)[number];

const SERVER = resolve(import.meta.dir, "..");
const ROOT = resolve(SERVER, "..");
const MAIN = join(SERVER, "src", "main.ts");

/// The blocking pool in `src/core/blocking.ts` uses tinypool workers.
/// A compiled executable can start only Workers included as build entrypoints.
/// tinypool starts workers from `entry/worker.js` beside the main bundle.
///
/// The build pins its root to `src/`.
/// `src/entry/worker.ts` always lands at `/$bunfs/root/entry/worker.js` inside the binary, even when `--entry` changes.
/// The entry hosts tinypool's worker and re-exports tasks from `src/core/blocking-worker.ts`.
export const WORKER = join(SERVER, "src", "entry", "worker.ts");
const SRC = join(SERVER, "src");

/// The bundle requires every lazy-loaded module to exist.
const LAZY_MODULES = ["src/server/index.ts", "src/cli/index.ts", "src/core/config.ts"];

/// The migration check searches for the first table declaration in the core migrations.
export const MIGRATION_MARKER = "CREATE TABLE omz.audit_log";

/// Bun downloads a foreign target runtime once. The 15-minute limit includes the download.
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

export interface Options {
  targets: Target[];
  outdir: string;
  release: string | undefined;
  entry: string;
  force: boolean;
}

class UsageError extends Error {}

export function findTarget(name: string): Target {
  const target = TARGETS.find((t) => t.bun === name || t.triple === name);
  if (!target) {
    const names = TARGETS.map((t) => `${t.bun} (${t.triple})`).join(", ");
    throw new UsageError(`unknown target ${name}; expected one of ${names}`);
  }
  return target;
}

export function parseArgs(argv: readonly string[]): Options {
  const targets: Target[] = [];
  let outdir = join(ROOT, "dist");
  let release: string | undefined;
  let entry = MAIN;
  let force = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = (): string => {
      const next = inline ?? argv[(index += 1)];
      if (next === undefined || next === "") throw new UsageError(`${flag} needs a value`);
      return next;
    };
    switch (flag) {
      case "--target":
        targets.push(findTarget(value()));
        break;
      case "--outdir":
        outdir = resolve(value());
        break;
      case "--release":
        release = value().replace(/^v/, "");
        break;
      case "--entry":
        entry = resolve(value());
        break;
      case "--force":
        force = true;
        break;
      default:
        throw new UsageError(`unknown argument ${arg}`);
    }
  }
  return { targets: targets.length > 0 ? [...new Set(targets)] : [...TARGETS], outdir, release, entry, force };
}

/// The binary's path for a target.
export function binaryPath(outdir: string, target: Target): string {
  return join(outdir, `bin-${target.triple}`, "omzero");
}

/// `path` relative to the working directory when it lies below it.
function shownPath(path: string): string {
  const shown = relative(process.cwd(), path);
  return shown.startsWith("..") ? path : shown;
}

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

/// Fails unless the package version is the release's: the binary prints `omzero <package version>`.
export function checkRelease(release: string | undefined, version: string = pkg.version): void {
  if (release !== undefined && release !== version) {
    throw new Error(`server/package.json is version ${version}, but the release is ${release}`);
  }
}

/// Fails with a clear message when a module `src/main.ts` imports does not exist yet.
function checkLazyModules(entry: string): void {
  if (entry !== MAIN) return;
  const missing = LAZY_MODULES.filter((path) => !existsSync(join(SERVER, path)));
  if (missing.length > 0) {
    throw new Error(
      `src/main.ts loads ${missing.map((m) => `server/${m}`).join(" and ")}, which ${missing.length === 1 ? "does" : "do"} not exist yet; ` +
        "the bundle cannot be built without them (use --entry to test the pipeline)",
    );
  }
}

/// The `bun build` command line for one target.
export function buildCommand(entry: string, target: Target, outfile: string): string[] {
  return [
    process.execPath,
    "build",
    entry,
    WORKER,
    `--root=${SRC}`,
    "--compile",
    `--target=${target.runtime}`,
    // Syntax and whitespace minification leave identifiers unchanged.
    // Stack traces and `constructor.name` retain source names.
    // Renaming identifiers saves little beside the runtime's size.
    "--minify-syntax",
    "--minify-whitespace",
    // Splitting makes one chunk for each lazy-loaded part rather than one bundle.
    // Parts include the server and each CLI command.
    // Bytecode lets a command parse and evaluate only reachable code, as in source execution.
    // `--version` CPU time fell from 170 ms to under 10 ms.
    // `--bytecode` builds CommonJS by default. Splitting and top-level await require ESM.
    "--splitting",
    "--bytecode",
    "--format=esm",
    // No source map: embedded, it added 25.7 MB to the x86_64 binary (217.5 -> 191.8 MB) that no user needs.
    // Stack traces keep function names (identifiers are not renamed) and point at the bundled chunk.
    // An optional native canvas that emf-converter (under ooxml-core, Drive's office snapshots) tries at run time.
    "--external=@napi-rs/canvas",
    // The daemon must not pick up a `.env` or `bunfig.toml` from whatever directory it starts in.
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    `--outfile=${outfile}`,
  ];
}

async function compile(entry: string, target: Target, outdir: string): Promise<string> {
  const outfile = binaryPath(outdir, target);
  mkdirSync(dirname(outfile), { recursive: true });
  rmSync(outfile, { force: true });
  rmSync(stampPath(outfile), { force: true });
  const proc = Bun.spawn(buildCommand(entry, target, outfile), {
    cwd: SERVER,
    stdout: "pipe",
    stderr: "pipe",
    timeout: BUILD_TIMEOUT_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) {
    const output = `${stdout}${stderr}`.trim();
    const why = proc.signalCode ? ` (killed by ${proc.signalCode}; the limit is ${BUILD_TIMEOUT_MS / 60000} min)` : "";
    const unresolved = [...output.matchAll(/Could not resolve:? "?([^"\n]+)"?/g)].map((m) => m[1]);
    const hint = unresolved.length > 0 ? `\nunresolved imports: ${unresolved.join(", ")}` : "";
    throw new Error(`bun build for ${target.runtime} failed with exit ${code}${why}${hint}\n${output}`);
  }
  removeSourceMaps(dirname(outfile));
  return outfile;
}

/// The files a build reads from this repository: every source file but the tests, and the wire contracts.
/// Package files and this script are added by [`inputsHash`].
export function inputFiles(src = SRC, contract = join(ROOT, "contract")): string[] {
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: src })]
    .filter((path) => !path.endsWith(".test.ts"))
    .map((path) => join(src, path));
  const contracts = existsSync(contract) ? [...new Bun.Glob("**/*").scanSync({ cwd: contract })].map((path) => join(contract, path)) : [];
  return [...files, ...contracts].toSorted();
}

/// A hash of everything that decides the binary for `target`: [`inputFiles`], the package files, this script,
/// Bun's version, the target and the entry.
export function inputsHash(entry: string, target: Target, files: readonly string[] = inputFiles()): string {
  const hasher = new Bun.CryptoHasher("sha256");
  const add = (text: string): void => {
    hasher.update(text);
    hasher.update("\0");
  };
  add(Bun.version);
  add(target.runtime);
  add(relative(ROOT, entry));
  const own = ["package.json", "bun.lock", "tsconfig.json", "build/compile.ts"].map((name) => join(SERVER, name));
  for (const file of [...own, ...files]) {
    add(relative(ROOT, file));
    if (existsSync(file)) hasher.update(readFileSync(file));
    add("");
  }
  return hasher.digest("hex");
}

/// Where the inputs hash of a built and checked binary is kept.
function stampPath(binary: string): string {
  return `${binary}.inputs`;
}

/// The stamp of `binary`: the inputs hash and the binary's size and modification time, so a replaced binary
/// is built again.
function stampOf(binary: string, hash: string): string {
  const stat = statSync(binary);
  return JSON.stringify({ hash, size: stat.size, mtimeMs: stat.mtimeMs });
}

/// Whether `binary` was built and checked from inputs with `hash` and is unchanged since.
export function upToDate(binary: string, hash: string): boolean {
  const file = stampPath(binary);
  if (!existsSync(binary) || !existsSync(file)) return false;
  return readFileSync(file, "utf8") === stampOf(binary, hash);
}

/// Records that `binary` was built and checked from inputs with `hash`.
export function stamp(binary: string, hash: string): void {
  writeFileSync(stampPath(binary), stampOf(binary, hash));
}

export function removeSourceMaps(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (name.endsWith(".map")) rmSync(join(dir, name), { force: true });
  }
}

/// Packaged binaries need embedded migration SQL to initialize the database.
export function checkMigrations(binary: string): void {
  if (!readFileSync(binary).includes(MIGRATION_MARKER)) {
    throw new Error(`${binary} does not embed the migrations (no "${MIGRATION_MARKER}")`);
  }
}

/// Runs `--version` when the binary is for this machine; it must print `omzero <version>`.
function checkVersion(binary: string, target: Target): string {
  if (target.platform !== process.platform || target.arch !== process.arch) return "not run (other platform)";
  const out = Bun.spawnSync([binary, "--version"], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
  const got = out.stdout.toString();
  const want = `omzero ${pkg.version}\n`;
  if (out.exitCode !== 0 || got !== want) {
    throw new Error(`${binary} --version printed ${JSON.stringify(got)} (exit ${out.exitCode}), expected ${JSON.stringify(want)}\n${out.stderr.toString()}`);
  }
  return got.trim();
}

/// A throwaway setup-mode config gives `serve` its own data directory and ports. Setup mode needs no database.
/// Service URLs let preparation run without a K3s node.
/// The check waits for `GET /healthz` to return 200. A 200 confirms every composed module loaded.
/// `--version` does not load those modules.
export async function checkServe(binary: string, target: Target, timeoutMs = 60_000): Promise<string> {
  if (target.platform !== process.platform || target.arch !== process.arch) return "not run (other platform)";
  const dir = mkdtempSync(join(tmpdir(), "omz-compile-serve-"));
  const [port, internal] = [await freePort(), await freePort()];
  const config = join(dir, "server.toml");
  // 192.0.2.0/24 is TEST-NET-1 and has no service. The health check ignores configured service URLs.
  writeFileSync(
    config,
    [
      `listen = "127.0.0.1:${port}"`,
      `data_dir = ${JSON.stringify(join(dir, "data"))}`,
      "[services]",
      `internal_port = ${internal}`,
      "[keycloak]",
      'url = "http://192.0.2.10:30900/kc"',
      "[vault]",
      'url = "http://192.0.2.10:30901"',
      "[zulip]",
      'url = "http://192.0.2.10:30902"',
      "[runtime]",
      'keycloak_health_url = "http://192.0.2.10:30900/kc/health/ready"',
      "",
    ].join("\n"),
  );
  // Clear inherited settings so the check cannot use a database or listener from the current environment.
  const env: Record<string, string | undefined> = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("OMZ_")),
  );
  env["OMZ_PUBLIC_IP"] = "none";
  const child = Bun.spawn([binary, "serve", "--config", config], { env, stdout: "pipe", stderr: "pipe" });
  const output = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
  try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        const [out, err] = await output;
        throw new Error(`${binary} serve exited ${child.exitCode} before /healthz answered\n${out}${err}`);
      }
      // Setup mode serves HTTPS with a generated certificate that clients do not trust yet.
      // v0.2.5 clients pinned its fingerprint. The health probe checks only whether the server started.
      const status = await fetch(`https://127.0.0.1:${port}/healthz`, {
        tls: { rejectUnauthorized: false },
        signal: AbortSignal.timeout(2_000),
      }).then(
        (response) => response.status,
        () => 0,
      );
      if (status === 200) return "/healthz 200";
      await Bun.sleep(200);
    }
    throw new Error(`${binary} serve: /healthz did not answer 200 within ${timeoutMs / 1000}s`);
  } finally {
    child.kill("SIGKILL");
    await child.exited;
    rmSync(dir, { recursive: true, force: true });
  }
}

/// A TCP port on 127.0.0.1 that nothing listens on right now.
function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => done(port));
    });
  });
}

export async function main(argv: readonly string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`compile: ${error.message}`);
    console.error("usage: bun build/compile.ts [--target <name>]... [--outdir <dir>] [--release <x.y.z>] [--entry <file>] [--force]");
    return 2;
  }
  try {
    checkRelease(options.release);
    checkLazyModules(options.entry);
    const files = inputFiles();
    for (const target of options.targets) {
      const started = performance.now();
      const hash = inputsHash(options.entry, target, files);
      const existing = binaryPath(options.outdir, target);
      if (!options.force && upToDate(existing, hash)) {
        const seconds = ((performance.now() - started) / 1000).toFixed(2);
        console.log(`${shownPath(existing)}  ${mib(statSync(existing).size)}  ${target.runtime}  ${seconds}s  up to date (inputs unchanged)`);
        continue;
      }
      const binary = await compile(options.entry, target, options.outdir);
      checkMigrations(binary);
      const version = checkVersion(binary, target);
      const serve = options.entry === MAIN ? await checkServe(binary, target) : "not run (--entry)";
      stamp(binary, hash);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const shown = shownPath(binary);
      console.log(
        `${shown}  ${mib(statSync(binary).size)}  ${target.runtime}  ${seconds}s  --version: ${version}  serve: ${serve}`,
      );
    }
  } catch (error) {
    console.error(`compile: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
