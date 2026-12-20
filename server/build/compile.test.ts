import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { buildCommand, findTarget, inputFiles, inputsHash, parseArgs, stamp, upToDate } from "./compile.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/// A scratch directory with `files` in it, removed after the test.
function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-compile-"));
  dirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe("compile command", () => {
  test("the release binary embeds no source map", () => {
    const target = findTarget("x86_64-unknown-linux-gnu");
    const args = buildCommand("src/main.ts", target, "/tmp/omzero");
    expect(args.filter((arg) => arg.startsWith("--sourcemap"))).toEqual([]);
    expect(args).toContain("--bytecode");
  });
});

describe("compile inputs", () => {
  test("--force is read, and builds are kept by default", () => {
    expect(parseArgs([]).force).toBe(false);
    expect(parseArgs(["--force"]).force).toBe(true);
  });

  test("the inputs are the sources without tests, and the contracts", () => {
    const src = tree({ "core/a.ts": "a", "core/a.test.ts": "t", "core/testdata/x.json": "{}" });
    const contract = tree({ "errors.md": "e", "docs/schema.json": "{}" });
    const names = inputFiles(src, contract).map((file) => file.replace(src, "src").replace(contract, "contract"));
    expect(names.toSorted()).toEqual(["contract/docs/schema.json", "contract/errors.md", "src/core/a.ts", "src/core/testdata/x.json"]);
  });

  test("the hash changes with a source, the target and the entry, and not with a test", () => {
    const src = tree({ "a.ts": "one", "a.test.ts": "t" });
    const target = findTarget("bun-linux-x64");
    const entry = join(src, "a.ts");
    const hash = (files = inputFiles(src, join(src, "none"))): string => inputsHash(entry, target, files);
    const first = hash();
    expect(hash()).toBe(first);
    writeFileSync(join(src, "a.test.ts"), "changed");
    expect(hash()).toBe(first);
    writeFileSync(join(src, "a.ts"), "two");
    const second = hash();
    expect(second).not.toBe(first);
    expect(inputsHash(entry, findTarget("bun-linux-arm64"), inputFiles(src, join(src, "none")))).not.toBe(second);
    expect(inputsHash(join(src, "b.ts"), target, inputFiles(src, join(src, "none")))).not.toBe(second);
  });

  test("a stamped binary is up to date until its inputs or the binary change", () => {
    const dir = tree({ "bin/omzero": "binary" });
    const binary = join(dir, "bin", "omzero");
    expect(upToDate(binary, "h1")).toBe(false);
    stamp(binary, "h1");
    expect(upToDate(binary, "h1")).toBe(true);
    expect(upToDate(binary, "h2")).toBe(false);
    utimesSync(binary, new Date(), new Date(Date.now() + 5000));
    expect(upToDate(binary, "h1")).toBe(false);
    stamp(binary, "h1");
    rmSync(binary);
    expect(upToDate(binary, "h1")).toBe(false);
  });
});
