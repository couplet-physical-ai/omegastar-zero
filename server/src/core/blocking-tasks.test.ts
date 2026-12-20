import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, test } from "bun:test";

import { TASKS } from "../blocking-tasks.ts";

// A merge can take a copy of `src/blocking-tasks.ts` with a module's lines commented out.
// The pool then fails at run time with `unknown blocking task "<module>.<task>"`.
// These checks fail in the tree instead, for whatever modules the tree holds.

const SRC = join(import.meta.dir, "..");
const registered = new Set(Object.keys(TASKS));

/// Module ids whose `blocking.ts` exists in this tree.
function modulesWithBlocking(): string[] {
  return [...new Bun.Glob("modules/*/blocking.ts").scanSync({ cwd: SRC })].map((path) => path.split("/")[1]!).toSorted();
}

/// Every source file of the server, without tests.
function sources(): string[] {
  return [...new Bun.Glob("**/*.ts").scanSync({ cwd: SRC })]
    .filter((path) => !path.endsWith(".test.ts") && !path.includes("node_modules/"))
    .map((path) => join(SRC, path));
}

/// A call of `runBlocking` with a literal task name, which is group 2.
const CALL = /runBlocking\s*(?:<[^()]*?>)?\(\s*(["'`])([A-Za-z0-9_-]+\.[A-Za-z0-9_]+)\1/g;

/// The literal task names `text` passes to `runBlocking`, without comment lines, so doc examples are not calls.
function namesIn(text: string): string[] {
  const code = text
    .split("\n")
    .map((line) => (/^\s*(\/\/|\*|\/\*)/.test(line) ? "" : line))
    .join("\n");
  return [...code.matchAll(CALL)].map((m) => m[2]!);
}

/// The literal task names passed to `runBlocking`, with the file that passes each.
function literalCalls(): [string, string][] {
  return sources().flatMap((file) => namesIn(readFileSync(file, "utf8")).map((name): [string, string] => [name, relative(SRC, file)]));
}

describe("blocking tasks", () => {
  test("core's own tasks are registered", () => {
    expect([...registered].some((name) => name.startsWith("core."))).toBe(true);
  });

  test("every task of every module's blocking.ts in this tree is registered as <module>.<task>", async () => {
    const missing: string[] = [];
    for (const module of modulesWithBlocking()) {
      const file = join(SRC, "modules", module, "blocking.ts");
      if (!existsSync(file)) continue;
      const { tasks } = (await import(file)) as { tasks?: Record<string, unknown> };
      for (const name of Object.keys(tasks ?? {})) {
        if (!registered.has(`${module}.${name}`)) missing.push(`${module}.${name}`);
      }
    }
    // A name listed here needs its module's two lines in src/blocking-tasks.ts.
    expect(missing).toEqual([]);
  });

  test("every literal name passed to runBlocking is registered", () => {
    const missing = literalCalls().filter(([name]) => !registered.has(name));
    expect(missing).toEqual([]);
  });

  test("the call-site scan finds literal names and skips comment lines and computed names", () => {
    const text = [
      '// called as `runBlocking<PmDoc>("docs.toProseMirror", { markdown })`.',
      ' * runBlocking("docs.example", args)',
      'const a = await runBlocking<Out>("docs.fold", args);',
      "const b = await runBlocking(`docs.${name}`, args);",
      "const c = await runBlocking('core.hash', args);",
    ].join("\n");
    expect(namesIn(text)).toEqual(["docs.fold", "core.hash"]);
  });
});
