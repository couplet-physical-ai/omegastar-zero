//! Packs `omzero-<rust triple>.tar.gz` release archives. The layout matches the release workflow's `Assemble assets`
//! step, so earlier installers and self-updaters unpack them unchanged.
//!
//! Usage: bun build/package.ts [--bin-dir <dir>] [--web <dir|tar.gz>] [--tui <dir>] [--out <dir>]
//!
//! `--bin-dir` selects the directory containing `bin-<triple>/omzero`. Its default is `dist/`.
//! `build/compile.ts` uses `--outdir` to choose the output directory.
//! Missing Linux binaries cause an error. Missing macOS binaries are skipped.
//!
//! `--web` accepts `dist/omegastar-zero-web.tar.gz`, the default built by `scripts/web-build.sh`.
//! It also accepts a directory containing the built app, with `index.html` at its top.
//!
//! `--tui` selects a directory with `omzero-tui-<triple>` or `omzero-tui-<arch>` builds.
//! When supplied, every Linux tarball must include one.
//!
//! `--out` sets the output directory. Its default is `dist/release/`.
//!
//! Linux tarballs hold `omzero` with mode 0755, `web/`, and `omzero-tui` with mode 0755 when `--tui` is supplied.
//! Linux archive order is `omzero`, `web/`, then `omzero-tui`. macOS tarballs hold only `omzero`.
//! `tar -czf` writes the archive, as before.

import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { TARGETS, type Target } from "./compile.ts";

const ROOT = resolve(import.meta.dir, "..", "..");

export interface Options {
  binDir: string;
  web: string;
  tui: string | undefined;
  out: string;
}

class UsageError extends Error {}

export function parseArgs(argv: readonly string[]): Options {
  const options: Options = {
    binDir: join(ROOT, "dist"),
    web: join(ROOT, "dist", "omegastar-zero-web.tar.gz"),
    tui: undefined,
    out: join(ROOT, "dist", "release"),
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const value = (): string => {
      const next = eq === -1 ? argv[(index += 1)] : arg.slice(eq + 1);
      if (next === undefined || next === "") throw new UsageError(`${flag} needs a value`);
      return resolve(next);
    };
    switch (flag) {
      case "--bin-dir":
        options.binDir = value();
        break;
      case "--web":
        options.web = value();
        break;
      case "--tui":
        options.tui = value();
        break;
      case "--out":
        options.out = value();
        break;
      default:
        throw new UsageError(`unknown argument ${arg}`);
    }
  }
  return options;
}

/// Runs a command that must succeed, bounded in time.
function run(cmd: string[]): void {
  const out = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", timeout: 10 * 60 * 1000 });
  if (out.exitCode !== 0) {
    throw new Error(`${cmd.join(" ")} failed (exit ${out.exitCode}): ${out.stderr.toString().trim()}`);
  }
}

/// `install -m 0755 <from> <to>`.
function install(from: string, to: string): void {
  copyFileSync(from, to);
  chmodSync(to, 0o755);
}

/// The web app as a directory: the given one, or the `web/` inside the tarball unpacked into `scratch`.
function webDir(web: string, scratch: string): string {
  if (!existsSync(web)) throw new Error(`no web app at ${web}; run scripts/web-build.sh or pass --web`);
  if (statSync(web).isDirectory()) return web;
  const stage = join(scratch, "web-stage");
  mkdirSync(stage, { recursive: true });
  run(["tar", "-xzf", web, "-C", stage]);
  const dir = join(stage, "web");
  if (!existsSync(dir)) throw new Error(`${web} has no web/ directory`);
  return dir;
}

/// The TUI build for a target: `omzero-tui-<triple>`, else `omzero-tui-<arch>` (the triple's first part).
export function tuiBinary(dir: string, target: Target): string | undefined {
  const names = [`omzero-tui-${target.triple}`, `omzero-tui-${target.triple.split("-")[0]}`];
  return names.map((name) => join(dir, name)).find((path) => existsSync(path));
}

/// Packs every target it has a binary for and returns the tarballs written.
export function pack(options: Options): string[] {
  const scratch = mkdtempSync(join(tmpdir(), "omzero-package-"));
  try {
    mkdirSync(options.out, { recursive: true });
    let web: string | undefined;
    const written: string[] = [];
    for (const target of TARGETS) {
      const binary = join(options.binDir, `bin-${target.triple}`, "omzero");
      if (!existsSync(binary)) {
        if (target.platform === "linux") throw new Error(`missing ${target.triple} build: ${binary}`);
        console.log(`skipping ${target.triple}: not built in this run`);
        continue;
      }
      const stage = join(scratch, "stage", target.triple);
      mkdirSync(stage, { recursive: true });
      install(binary, join(stage, "omzero"));
      const entries = ["omzero"];
      if (target.platform === "linux") {
        web ??= webDir(options.web, scratch);
        cpSync(web, join(stage, "web"), { recursive: true });
        entries.push("web");
        if (options.tui !== undefined) {
          const tui = tuiBinary(options.tui, target);
          if (tui === undefined) throw new Error(`no omzero-tui build for ${target.triple} in ${options.tui}`);
          install(tui, join(stage, "omzero-tui"));
          entries.push("omzero-tui");
        }
      }
      const tarball = join(options.out, `omzero-${target.triple}.tar.gz`);
      rmSync(tarball, { force: true });
      run(["tar", "-czf", tarball, "-C", stage, ...entries]);
      written.push(tarball);
    }
    return written;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function main(argv: readonly string[]): number {
  let options: Options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`package: ${error.message}`);
    console.error("usage: bun build/package.ts [--bin-dir <dir>] [--web <dir|tar.gz>] [--tui <dir>] [--out <dir>]");
    return 2;
  }
  try {
    for (const tarball of pack(options)) {
      console.log(`${tarball}  ${(statSync(tarball).size / 1024 / 1024).toFixed(1)} MiB`);
    }
  } catch (error) {
    console.error(`package: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  return 0;
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
