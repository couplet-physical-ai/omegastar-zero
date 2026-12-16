// @vitest-environment jsdom
// The page's map budget: prosemirror-tables maps at most 1,000,000 slots per page, in document order. 3,000 tables of
// 99,900 slots (under the floor; one row of 100 cells at colspan 999, the smallest such table), loaded or from a peer:
// only the first 10 are mapped, the page opens, a later one shown is read-only with the sentence.
import "../../../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent } from "@testing-library/react";
import type { Node as PMNode } from "@tiptap/pm/model";
import { BUDGET_TEXT } from "./limits";
import { cell, editableOutside, grew, heap, opens, rows, table, tick, wrapperOf } from "./limits.testkit";

/** Every table the real builder maps (the guard wraps this spy, as it wraps the real one in the app). */
const built = vi.hoisted(() => new Set<string>());
vi.mock("@tiptap/pm/tables", async (load) => {
  const m = await load<typeof import("@tiptap/pm/tables")>();
  const real = m.TableMap.get.bind(m.TableMap);
  m.TableMap.get = (t: PMNode) => (built.add(String(t.attrs.blockId)), real(t));
  return m;
});

const warn = console.warn;
beforeAll(() => void vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void (a.join(" ").includes("Invalid access") || warn(...a))));
afterAll(() => void vi.restoreAllMocks());

const id = (i: number) => `many${String(i).padStart(6, "0")}`;
/** 3,000 tables of one row of 100 cells at colspan 999 (the maps they'd need: 3,000 x 99,900 slots, over 2.4 GB). */
const many = () => Array.from({ length: 3000 }, (_, i) => table(id(i), rows(1, () => Array.from({ length: 100 }, () => cell(999)))));
const mapped = () => [...built].filter((b) => b.startsWith("many")).toSorted();
const firstTen = Array.from({ length: 10 }, (_, i) => id(i));

describe.each(opens)("3,000 tables of 99,900 slots, %s", (_how, open) => {
  it("only the first 10 are mapped (1,000,000 budget); a later one shown is read-only with the sentence", { timeout: 300_000 }, async () => {
    built.clear();
    const json = many();
    const before = heap();
    const m = await open(json);
    grew(before, 1800, "3,000 tables");
    expect(mapped()).toEqual(firstTen);
    act(() => fireEvent.click(wrapperOf(m, id(10)).querySelector("button")!));
    await tick();
    expect(wrapperOf(m, id(10)).querySelector(".os-tbl-more > span")!.textContent).toBe(BUDGET_TEXT);
    expect(mapped()).toEqual(firstTen);
    editableOutside(m);
    m.close();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
