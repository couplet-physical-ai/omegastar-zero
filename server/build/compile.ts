//! Builds the `omzero` executable for each release target with `bun build --compile`.
//!
//! Usage: bun build/compile.ts [--target <name>]... [--outdir <dir>] [--release <x.y.z>] [--entry <file>]
//!
//! Each target lands in `<outdir>/bin-<rust triple>/omzero`, the artifact layout the release workflow
//! packs (`build/package.ts`). `--target` takes a Bun target (`bun-linux-x64`) or a Rust triple
//! (`x86_64-unknown-linux-gnu`) and may repeat; without it every target is built. `--outdir` defaults to
//! the repository's `dist/`. `--release` fails the build unless `server/package.json` carries that version,
//! which is the one the binary prints. `--entry` replaces `src/main.ts` (to test the pipeline).
//!
//! Every binary is checked to embed the migrations, and the one for this machine also runs `--version`.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import pkg from "../package.json" with { type: "json" };

/// The release targets: the Bun target name, the runtime Bun compiles in, and the Rust triple the release
/// assets are named after. x86_64 uses Bun's baseline runtime (no AVX2), so the binary runs on every CPU
/// the Rust build ran on, including virtual machines with a generic CPU model.
export const TARGETS = [
  { bun: "bun-linux-x64", runtime: "bun-linux-x64-baseline", triple: "x86_64-unknown-linux-gnu", platform: "linux", arch: "x64" },
  { bun: "bun-linux-arm64", runtime: "bun-linux-arm64", triple: "aarch64-unknown-linux-gnu", platform: "linux", arch: "arm64" },
  { bun: "bun-darwin-arm64", runtime: "bun-darwin-arm64", triple: "aarch64-apple-darwin", platform: "darwin", arch: "arm64" },
] as const;

export type Target = (typeof TARGETS)[number];

const SERVER = resolve(import.meta.dir, "..");
const ROOT = resolve(SERVER, "..");
const MAIN = join(SERVER, "src", "main.ts");

/// The blocking pool's worker (`src/core/blocking.ts`). A compiled executable can only start a Worker that is an
/// entrypoint of the build. With the root pinned to `src/` it is always `/$bunfs/root/core/blocking-worker.js`,
/// where `blocking.ts` looks for it, whatever `--entry` is.
export const WORKER = join(SERVER, "src", "core", "blocking-worker.ts");
const SRC = join(SERVER, "src");

/// Modules `src/main.ts` loads on demand; the bundle fails without them.
const LAZY_MODULES = ["src/server/index.ts", "src/cli/index.ts", "src/core/config.ts"];

/// A line every build must embed: the first table of the core migrations.
export const MIGRATION_MARKER = "CREATE TABLE omz.audit_log";

/// Bun downloads the runtime of a foreign target once; this bounds the build including that download.
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

export interface Options {
  targets: Target[];
  outdir: string;
  release: string | undefined;
  entry: string;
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
      default:
        throw new UsageError(`unknown argument ${arg}`);
    }
  }
  return { targets: targets.length > 0 ? [...new Set(targets)] : [...TARGETS], outdir, release, entry };
}

/// The binary's path for a target.
export function binaryPath(outdir: string, target: Target): string {
  return join(outdir, `bin-${target.triple}`, "omzero");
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
    // Whitespace and syntax only: identifiers keep their names, so stack traces and `constructor.name`
    // read as in the source. Renaming identifiers saves almost nothing next to the runtime's size.
    "--minify-syntax",
    "--minify-whitespace",
    // Embedded in the executable: stack traces point at source files and lines.
    "--sourcemap=linked",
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
  // The source map is inside the executable; the side file is not needed.
  rmSync(`${outfile}.map`, { force: true });
  rmSync(join(dirname(outfile), "blocking-worker.js.map"), { force: true });
  return outfile;
}

/// Fails unless the executable embeds the migrations (they are imported as text).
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

export async function main(argv: readonly string[]): Promise<number> {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`compile: ${error.message}`);
    console.error("usage: bun build/compile.ts [--target <name>]... [--outdir <dir>] [--release <x.y.z>] [--entry <file>]");
    return 2;
  }
  try {
    checkRelease(options.release);
    checkLazyModules(options.entry);
    for (const target of options.targets) {
      const started = performance.now();
      const binary = await compile(options.entry, target, options.outdir);
      checkMigrations(binary);
      const version = checkVersion(binary, target);
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const shown = relative(process.cwd(), binary);
      console.log(`${shown.startsWith("..") ? binary : shown}  ${mib(statSync(binary).size)}  ${target.runtime}  ${seconds}s  --version: ${version}`);
    }
  } catch (error) {
    console.error(`compile: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
