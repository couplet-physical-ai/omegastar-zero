// @vitest-environment jsdom
// limits.ts keeps prosemirror-tables from mapping huge tables by wrapping TableMap.get: that holds only while the
// library builds every map there. An upgrade that adds another builder fails here, with the version, until re-read.
import "../../../testing/setup";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import { TableMap } from "@tiptap/pm/tables";
import "./limits";

const dir = resolve(process.cwd(), "node_modules/prosemirror-tables");
const count = (s: string, re: RegExp) => s.match(re)?.length ?? 0;

it.each(["dist/index.js", "dist/index.cjs"])("prosemirror-tables 1.8.5 (%s) builds a map only in TableMap.get", (file) => {
  const pkg = JSON.parse(readFileSync(`${dir}/package.json`, "utf8")) as { version: string };
  const js = readFileSync(`${dir}/${file}`, "utf8");
  const sites = { version: pkg.version, newTableMap: count(js, /new TableMap\(/g), computeMap: count(js, /\bcomputeMap\(/g) };
  expect(sites).toEqual({ version: "1.8.5", newTableMap: 1, computeMap: 2 });
  expect(js).toMatch(/static get\(table\) \{\s*return readFromCache\(table\) \|\| addToCache\(table, computeMap\(table\)\);\s*\}/);
  const builder = js.slice(js.indexOf("function computeMap("), js.indexOf("function findWidth("));
  expect(count(builder, /new TableMap\(/g)).toBe(1);
});

it("the guard is installed: TableMap.get is limits.ts's wrapper, not the library's", () => {
  expect(TableMap.get.toString()).toContain("noMap");
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
