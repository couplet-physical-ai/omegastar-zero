import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

// Libraries that take tens of milliseconds to load and serve one feature each.
// A server start must not load them: each restart would wait for them before the port answers.
// The modules that use them load them on first use, with `import()`.
const LOADED_ON_USE = ["@anthropic-ai/sdk", "webdav", "axios", "libre-graph-api-typescript-axios", "ooxml-core"];

const here = import.meta.dir;

/// The modules a file imports by value; `import type` and `export type` load nothing.
function importsOf(file: string): string[] {
  const text = readFileSync(file, "utf8");
  const found: string[] = [];
  for (const match of text.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+"([^"]+)"/gms)) {
    const line = match[0];
    if (/^\s*import\s+type\s/.test(line) || /^\s*export\s+type\s/.test(line)) continue;
    found.push(match[1] ?? "");
  }
  return found;
}

/// Every chain of static imports from `entry` that reaches a library of `LOADED_ON_USE`.
function heavyChains(entry: string): string[] {
  const seen = new Set<string>();
  const bad: string[] = [];
  const walk = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of importsOf(file)) {
      if (spec.startsWith(".")) {
        const target = join(dirname(file), spec);
        if (existsSync(target)) walk(target);
      } else if (LOADED_ON_USE.some((name) => spec === name || spec.startsWith(`${name}/`))) {
        bad.push(`${relative(here, file)} → ${spec}`);
      }
    }
  };
  walk(join(here, entry));
  return bad;
}

describe("the server's start", () => {
  test("loads no library that serves a single feature", () => {
    expect(heavyChains("serve.ts")).toEqual([]);
  });

  test("the check finds such a library when a module imports it", () => {
    expect(heavyChains("../modules/drive/opencloud.ts")).toContain("../modules/drive/opencloud.ts → webdav");
  });
});
