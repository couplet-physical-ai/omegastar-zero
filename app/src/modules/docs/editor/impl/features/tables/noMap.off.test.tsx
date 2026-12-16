// @vitest-environment jsdom
// The no-map rows can fail: just past the floor (101,000 slots) and just past the page's map budget (11 tables of
// 99,900), small enough to map unguarded (about 1 and 9 MB). With limits.ts's wrapper taken off TableMap.get, the spy
// sees the builder called for those tables and each row fails; with it back, the same rows pass.
import "../../../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TableMap } from "@tiptap/pm/tables";
import { cell, opens, rows, table, type J, type M } from "./limits.testkit";

/** Every table the real builder maps; `unguarded` is TableMap.get before limits.ts wraps it. */
const spy = vi.hoisted(() => ({ built: new Set<string>(), unguarded: null as unknown as (t: PMNode) => TableMap }));
vi.mock("@tiptap/pm/tables", async (load) => {
  const m = await load<typeof import("@tiptap/pm/tables")>();
  const real = m.TableMap.get.bind(m.TableMap);
  m.TableMap.get = spy.unguarded = (t: PMNode) => (spy.built.add(String(t.attrs.blockId)), real(t));
  return m;
});

const warn = console.warn;
beforeAll(() => void vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void (a.join(" ").includes("Invalid access") || warn(...a))));
afterAll(() => void vi.restoreAllMocks());

const id = (i: number) => `small${String(i).padStart(5, "0")}`;
const cases: [string, () => J[], () => void][] = [
  ["a table of 101 rows x colspan 1000 (past the floor) is never mapped", () => [table("overfloor1", rows(101, () => [cell(1000)]))], () => expect(spy.built.has("overfloor1")).toBe(false)],
  [
    "of 11 tables of 99,900 slots only the first 10 are mapped (1,000,000 budget)",
    () => Array.from({ length: 11 }, (_, i) => table(id(i), rows(1, () => Array.from({ length: 100 }, () => cell(999))))),
    () => expect([...spy.built].filter((b) => b.startsWith("small")).toSorted()).toEqual(Array.from({ length: 10 }, (_, i) => id(i))),
  ],
];

describe.each(opens)("%s", (_how, open) => {
  it.each(cases)("%s: fails with the guard off, passes with it on", async (_name, tables, row) => {
    const guarded = TableMap.get;
    const run = async (get: typeof TableMap.get) => {
      TableMap.get = get;
      spy.built.clear();
      const m: M = await open(tables());
      m.close();
      return row;
    };
    try {
      expect(await run(spy.unguarded)).toThrow();
    } finally {
      TableMap.get = guarded;
    }
    (await run(guarded))();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
