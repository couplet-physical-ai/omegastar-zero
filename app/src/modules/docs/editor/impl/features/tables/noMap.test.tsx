// @vitest-environment jsdom
// No table makes the editor build a huge prosemirror-tables map: one past the floor gets none, and a read-only partial
// paint with a sentence. Loaded or arriving from a peer, the page opens and stays editable outside it; a spy on the
// real map builder shows what was mapped. The page's map budget: noMap.many.test.tsx.
import "../../../testing/setup";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { act } from "@testing-library/react";
import * as Y from "yjs";
import type { Node as PMNode } from "@tiptap/pm/model";
import { NodeSelection } from "@tiptap/pm/state";
import { TableMap } from "@tiptap/pm/tables";
import { cell, editableOutside, grew, heap, mount, opens, page, rows, table, tick, wrapperOf } from "./limits.testkit";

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

/** 100,000 rows of one colspan-1000 cell: 10^8 slots. */
const tallWide = () => table("tallwide01", rows(100_000, () => [cell(1000)]));
/** One row of 1,000 cells at colspan 1000 (10^6 columns), then 99 short rows: 10^8 slots from 1,099 cells. */
const wideRow = () => table("widerow001", rows(100, (r) => (r ? [cell(1)] : Array.from({ length: 1000 }, () => cell(1000)))));
describe.each(opens)("a hostile table, %s", (_how, open) => {
  it("one cell of colspan 10^8 reads as colspan 1000 and paints whole: a 1,000-slot table", async () => {
    built.clear();
    const m = await open([table("onecell001", [{ type: "tableRow", content: [cell(100_000_000)] }])]);
    const t = m.editor.state.doc.child(1);
    expect([t.firstChild!.firstChild!.attrs.colspan, TableMap.get(t).width]).toEqual([1000, 1000]);
    expect(wrapperOf(m, "onecell001").querySelector("tbody")).not.toBeNull();
    editableOutside(m);
    m.close();
  });

  it("100,000 rows x colspan 1000: never mapped, its first 100 rows read-only with the sentence; heap +< 1,200 MB", { timeout: 300_000 }, async () => {
    built.clear();
    const json = [tallWide()];
    const before = heap();
    const m = await open(json);
    grew(before, 1200, "100,000 rows x colspan 1000");
    expect(built.has("tallwide01")).toBe(false);
    const w = wrapperOf(m, "tallwide01");
    expect(w.querySelectorAll("tr").length).toBe(100);
    expect(w.querySelector(".os-tbl-more > span")!.textContent).toBe("Too large to show in full or edit here (over 100,000 cells): 99,900 more rows not shown");
    editableOutside(m);
    m.close();
  });

  it("1,000 cells x colspan 1000 in one row over 100 rows: never mapped, nothing painted past the floor; heap +< 60 MB", { timeout: 120_000 }, async () => {
    built.clear();
    const json = [wideRow()];
    const before = heap();
    const m = await open(json);
    grew(before, 60, "1,000 x colspan 1000 over 100 rows");
    expect(built.has("widerow001")).toBe(false);
    expect(wrapperOf(m, "widerow001").querySelector(".os-tbl-more > span")!.textContent).toContain("100 more rows not shown");
    editableOutside(m);
    m.close();
  });
});

const over = () => table("overfloor1", rows(101, () => [cell(1000)]));

describe("a table past the floor", () => {
  it("takes no selection inside: a text selection placed in it becomes the table, selected whole", { timeout: 60_000 }, async () => {
    const m = await mount(page(over()));
    const at = m.editor.state.doc.firstChild!.nodeSize;
    act(() => void m.editor.commands.setTextSelection(at + 4));
    const sel = m.editor.state.selection;
    expect([sel instanceof NodeSelection, sel.from]).toEqual([true, at]);
    m.close();
  });

  it("a peer shrinks it under the floor: it becomes a normal table, mapped for real (no empty map was cached)", { timeout: 60_000 }, async () => {
    built.clear();
    const m = await mount(page(over()));
    expect(built.has("overfloor1")).toBe(false);
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(m.ydoc));
    (peer.getXmlFragment("default").get(1) as Y.XmlElement).delete(99, 2);
    act(() => Y.applyUpdate(m.ydoc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(m.ydoc))));
    await tick();
    const t = m.editor.state.doc.child(1);
    expect([t.childCount, TableMap.get(t).width, TableMap.get(t).height]).toEqual([99, 1000, 99]);
    expect(built.has("overfloor1")).toBe(true);
    expect(wrapperOf(m, "overfloor1").querySelector("tbody")).not.toBeNull();
    m.close();
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
