// Runs `interop.mjs` (yjs + @tiptap/y-tiptap) from a scratch copy with `npm ci` done, outside the source tree.
// `undefined` without Node, npm or network, unless `DOCMODEL_INTEROP_REQUIRED=1` (then it fails).
// Use `DOCMODEL_INTEROP_TMPDIR` when set; otherwise use `docmodel-interop` in the system temp directory.
// The scratch root stays outside the source tree.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function interopDir(): string {
  return import.meta.dir;
}

function tmpRoot(): string {
  const env = process.env.DOCMODEL_INTEROP_TMPDIR;
  return env !== undefined && env !== "" ? env : path.join(os.tmpdir(), "docmodel-interop");
}

function required(): boolean {
  return process.env.DOCMODEL_INTEROP_REQUIRED === "1";
}

/** The scratch copy with `node_modules` installed, or `undefined` (asserting it is not required). */
export function workdir(): string | undefined {
  const work = setup();
  if (work === undefined && required()) {
    throw new Error("Node interop required but node or node_modules is missing");
  }
  if (work === undefined) {
    console.error("skipped: Node/npm unavailable or offline (see tests/interop/README.md)");
  }
  return work;
}

function setup(): string | undefined {
  const work = path.join(tmpRoot(), "docmodel-interop-node");
  try {
    mkdirSync(work, { recursive: true });
    for (const f of ["package.json", "package-lock.json", "interop.mjs"]) {
      copyFileSync(path.join(interopDir(), f), path.join(work, f));
    }
  } catch {
    return undefined;
  }
  if (!existsSync(path.join(work, "node_modules/@tiptap/y-tiptap/package.json"))) {
    const ci = spawnSync("timeout", ["300", "npm", "ci", "--no-audit", "--no-fund", "--loglevel=error"], {
      cwd: work,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (ci.error !== undefined || ci.status !== 0) return undefined;
  }
  return work;
}

/** `node interop.mjs <mode> <dir>` with the editor's schema, bounded to `secs` seconds. */
export function run(work: string, mode: string, dir: string, secs: number): SpawnSyncReturns<Buffer> {
  const out = spawnSync("timeout", [String(secs), "node", path.join(work, "interop.mjs"), mode, dir], {
    env: { ...process.env, DOCMODEL_SCHEMA_DIR: path.join(interopDir(), "../../../../../../contract/docs/schema") },
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 256 << 20,
  });
  if (out.error !== undefined) throw new Error(`run node: ${String(out.error)}`);
  return out;
}

/** A fresh directory under the scratch root for one batch of `.rust.json` cases. */
export function batchDir(name: string): string {
  const dir = path.join(tmpRoot(), `docmodel-${name}-${process.pid}`);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  return dir;
}
