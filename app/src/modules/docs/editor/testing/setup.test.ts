// @vitest-environment jsdom
// Every editor and schema test file imports the shared jsdom setup first.
import "./setup";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOTS = [join(__dirname, ".."), join(__dirname, "../../schema")];
const isTest = (f: string) => /\.test\.tsx?$/.test(f);
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : isTest(e.name) ? [join(dir, e.name)] : []));
}

describe("shared test setup", () => {
  it("is the first import of every test file", () => {
    const missing = ROOTS.flatMap(files).filter((f) => {
      const first = readFileSync(f, "utf8").split("\n").find((l) => l.startsWith("import "));
      return !first || !/^import "(\.\.?\/)+(editor\/)?testing\/setup";$|^import "\.\/setup";$/.test(first);
    });
    expect(missing.map((f) => relative(join(__dirname, "../.."), f))).toEqual([]);
  });
});
