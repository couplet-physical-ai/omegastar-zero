// @vitest-environment jsdom
// The page's painted-row budget (MAX_PAGE_ROWS, 20,000): rows cost DOM at any width, so a page of many narrow tables
// (3,000 x 100 one-cell rows took 1.4 GB of DOM and 95 s to open in Chromium) paints 20,000 rows, then collapses the
// rest behind "Show table", as the 300,000-cell bound does. DocStatic and the live editor, loaded and from a peer.
import "../../../testing/setup";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render } from "@testing-library/react";
import { DocStatic } from "../../../DocStatic";
import { MAX_PAGE_ROWS, pagePlan, shownTables, type Painted } from "../../../tableDom";
import type { DocServices } from "../../../types";
import { cell, editableOutside, opens, page, rows, table, tick, wrapperOf, type J } from "./limits.testkit";

const warn = console.warn;
beforeAll(() => void vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void (a.join(" ").includes("Invalid access") || warn(...a))));
afterAll(() => void vi.restoreAllMocks());
afterEach(() => shownTables.clear());

const id = (i: number) => `narrow${String(i).padStart(4, "0")}`;
/** `n` tables of 100 one-cell rows. */
const narrow = (n: number, from = 0) => Array.from({ length: n }, (_, i) => table(id(from + i), rows(100, () => [cell(1)])));
const collapsed = (root: Element) => [...root.querySelectorAll(".tableWrapper button")].filter((b) => b.textContent?.startsWith("Show table")).length;
const painted = (root: Element) => root.querySelectorAll("tr").length;

function staticPage(tables: J[]) {
  const r = render(<DocStatic doc={page(...tables)} width="narrow" services={{ openLink: () => {} } as unknown as DocServices} />);
  return { root: r.container, close: () => r.unmount() };
}

it("the plan counts painted rows only: a table the cell bound collapses does not use up the row budget", () => {
  const blocks: Painted[] = [[290_000, 10], [20_000, 5_000], [10, 19_990], [0, 1]];
  expect([...pagePlan(blocks, (b) => b, () => false)]).toEqual([blocks[1], blocks[3]]);
});

describe("300 tables of 100 one-cell rows (30,000 rows, 30,000 cells)", () => {
  it("DocStatic paints the first 20,000 rows and collapses the last 100 tables", { timeout: 120_000 }, () => {
    const s = staticPage(narrow(300));
    expect([painted(s.root), collapsed(s.root)]).toEqual([MAX_PAGE_ROWS, 100]);
    s.close();
  });

  it.each(opens)("the live editor, %s: the same, and the page stays editable", { timeout: 300_000 }, async (_how, open) => {
    const m = await open(narrow(300));
    expect([painted(m.r.container), collapsed(m.r.container)]).toEqual([MAX_PAGE_ROWS, 100]);
    editableOutside(m);
    m.close();
  });
});

/** A table past the floor (1,000 rows x colspan 1000) paints 100 rows, so 199 tables of 100 rows still fit. */
const tables = () => [table("overfloor1", rows(1000, () => [cell(1000)])), ...narrow(199)];

describe("rows painted, not rows held", () => {
  it("DocStatic: a table painted in part counts the rows it paints", { timeout: 120_000 }, () => {
    const s = staticPage(tables());
    expect([painted(s.root), collapsed(s.root)]).toEqual([MAX_PAGE_ROWS, 0]);
    s.close();
  });

  it.each(opens)("the live editor, %s: the same", { timeout: 300_000 }, async (_how, open) => {
    const m = await open(tables());
    expect([painted(m.r.container), collapsed(m.r.container)]).toEqual([MAX_PAGE_ROWS, 0]);
    m.close();
  });
});

const one = () => [table("tworows001", rows(MAX_PAGE_ROWS, () => [cell(1)]))];

describe("one table of 20,000 one-cell rows", () => {
  it("DocStatic paints it whole", { timeout: 120_000 }, () => {
    const s = staticPage(one());
    expect([painted(s.root), collapsed(s.root)]).toEqual([MAX_PAGE_ROWS, 0]);
    s.close();
  });

  it("the live editor paints it whole, editable", { timeout: 300_000 }, async () => {
    const m = await opens[0][1](one());
    expect([painted(m.r.container), collapsed(m.r.container)]).toEqual([MAX_PAGE_ROWS, 0]);
    expect(wrapperOf(m, "tworows001").getAttribute("contenteditable")).toBeNull();
    m.close();
  });
});

const byHand = () => [...narrow(200), table("overfloor1", rows(101, () => [cell(1000)]))];

describe("a table shown by hand past the budget", () => {

  it.each(opens)("live, %s: it paints within the floor (100 rows, read-only, the sentence)", { timeout: 300_000 }, async (_how, open) => {
    const m = await open(byHand());
    expect(collapsed(wrapperOf(m, "overfloor1"))).toBe(1);
    act(() => fireEvent.click(wrapperOf(m, "overfloor1").querySelector("button")!));
    await tick();
    const w = wrapperOf(m, "overfloor1");
    expect([w.querySelectorAll("tr").length, w.getAttribute("contenteditable")]).toEqual([100, "false"]);
    expect(w.querySelector(".os-tbl-more > span")!.textContent).toContain("1 more row not shown");
    m.close();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
