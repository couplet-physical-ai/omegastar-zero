// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import { pmSchema } from "../../../../schema/pm";
import { bigDoc } from "../../../dev/bigDoc";
import { doc, makeEditor, p, tick, type } from "./testkit";
import { search, nearest } from "./find/search";
import { MAX_DECORATED, findKey } from "./find/plugin";
import { expandState } from "../../../views/blocks";

let editor: Editor;
afterEach(() => editor?.destroy());

const opts = (query: string, o: { caseSensitive?: boolean; wholeWord?: boolean } = {}) => ({ query, caseSensitive: false, wholeWord: false, ...o });
const mention = { type: "mention", attrs: { email: "a@example.com", label: "Ada" } };

describe("search", () => {
  const d = Node.fromJSON(pmSchema(), doc(p("Foo foo food"), { type: "paragraph", content: [{ type: "text", text: "x foo" }, mention, { type: "text", text: "foo." }] }, p("fo"), p("o")));

  it("counts with case and whole-word options, and maps offsets to positions across inline atoms", () => {
    expect(search(d, opts("foo")).length).toBe(5);
    expect(search(d, opts("foo", { caseSensitive: true })).length).toBe(4);
    expect(search(d, opts("foo", { wholeWord: true })).length).toBe(4);
    for (const m of search(d, opts("foo"))) expect(d.textBetween(m.from, m.to).toLowerCase()).toBe("foo");
  });

  it("never matches across blocks and treats the query literally", () => {
    expect(search(d, opts("foo")).every((m) => d.resolve(m.from).parent === d.resolve(m.to).parent)).toBe(true);
    expect(search(d, opts("fo o")).length).toBe(0);
    expect(search(d, opts(".")).length).toBe(1);
    expect(search(d, opts("")).length).toBe(0);
  });

  it("finds the first match at or after a position, wrapping", () => {
    const ms = [{ from: 5, to: 6 }, { from: 10, to: 11 }];
    expect([nearest(ms, 0), nearest(ms, 6), nearest(ms, 11), nearest([], 3)]).toEqual([0, 1, 0, -1]);
  });

  it("stays fast on a 200 KB document", () => {
    const big = Node.fromJSON(pmSchema(), bigDoc(200));
    const t = performance.now();
    const n = search(big, opts("thermal")).length;
    const ms = performance.now() - t;
    expect(n).toBeGreaterThan(500);
    expect(ms).toBeLessThan(400);
  });
});

describe("find and replace in the editor", () => {
  const decos = (e: Editor) => findKey.getState(e.state)!.decos.find();

  it("decorates every match, marks the current one, steps and wraps", async () => {
    ({ editor } = await makeEditor(doc(p("one two one"), p("one"))));
    editor.commands.osFindSet(opts("one"));
    const s = findKey.getState(editor.state)!;
    expect([s.matches.length, s.current]).toEqual([3, 0]);
    expect(decos(editor).length).toBe(3);
    editor.commands.osFindStep(-1);
    expect(findKey.getState(editor.state)!.current).toBe(2);
    editor.commands.osFindStep(1);
    expect(findKey.getState(editor.state)!.current).toBe(0);
    const current = decos(editor).filter((d) => (d as unknown as { type: { attrs: { class: string } } }).type.attrs.class.includes("os-find-cur"));
    expect(current.length).toBe(1);
    editor.commands.osFindClose();
    expect(decos(editor).length).toBe(0);
  });

  it("paints only a window of matches around the current one on huge result sets", async () => {
    ({ editor } = await makeEditor(doc(p("ab ".repeat(1500)))));
    editor.commands.osFindSet(opts("ab"));
    expect(findKey.getState(editor.state)!.matches.length).toBe(1500);
    expect(decos(editor).length).toBe(MAX_DECORATED);
    editor.commands.osFindStep(-1);
    const s = findKey.getState(editor.state)!;
    expect(s.current).toBe(1499);
    expect(s.shown).toEqual([1500 - MAX_DECORATED, 1500]);
    expect(decos(editor).some((d) => d.from === s.matches[1499]!.from)).toBe(true);
  });

  it("maps matches through edits at once and recounts after typing pauses", async () => {
    ({ editor } = await makeEditor(doc(p("aa bb aa"))));
    editor.commands.osFindSet(opts("aa"));
    editor.commands.focus("start");
    type(editor, "aa ");
    const s = findKey.getState(editor.state)!;
    expect([s.matches.length, s.stale]).toEqual([2, true]);
    // The recount runs after a typing pause; poll (a loaded box delays timers).
    for (let i = 0; i < 100 && findKey.getState(editor.state)!.matches.length !== 3; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(findKey.getState(editor.state)!.matches.length).toBe(3);
  });

  it("replaces the current match, then moves on", async () => {
    ({ editor } = await makeEditor(doc(p("cat cat cat"))));
    editor.commands.osFindSet(opts("cat"));
    editor.commands.osFindStep(1);
    expect(editor.commands.osReplaceCurrent("dog")).toBe(true);
    expect(editor.state.doc.textContent).toBe("cat dog cat");
    expect(findKey.getState(editor.state)!.matches.length).toBe(2);
    expect(findKey.getState(editor.state)!.current).toBe(1);
  });

  it("replace all is one transaction and one undo step", async () => {
    ({ editor } = await makeEditor(doc(p("foo bar foo"), p("foo")), { ydoc: true }));
    editor.commands.focus("end");
    type(editor, "!");
    await new Promise((r) => setTimeout(r, 10));
    let steps = 0;
    editor.on("transaction", ({ transaction }) => (steps += transaction.docChanged ? 1 : 0));
    editor.commands.osFindSet(opts("foo"));
    expect(editor.commands.osReplaceAll("qux")).toBe(true);
    expect(steps).toBe(1);
    expect(editor.state.doc.textContent).toBe("qux bar quxqux!");
    await tick();
    editor.commands.undo();
    expect(editor.state.doc.textContent).toBe("foo bar foofoo!");
  });

  it("opens the collapsed expands around the current match, and every expand replace all edits", async () => {
    const expand = (id: string, text: string) => ({ type: "expand", attrs: { blockId: id, title: "Details" }, content: [p(text)] });
    ({ editor } = await makeEditor(doc(p("intro"), expand("exfindaaaa", "a hidden needle"), expand("exfindbbbb", "another needle"))));
    expandState.set("exfindaaaa", false);
    expandState.set("exfindbbbb", false);
    editor.commands.osFindSet(opts("needle"));
    expect([expandState.isOpen("exfindaaaa"), expandState.isOpen("exfindbbbb")]).toEqual([true, false]);
    editor.commands.osFindStep(1);
    expect(expandState.isOpen("exfindbbbb")).toBe(true);
    expandState.set("exfindaaaa", false);
    expandState.set("exfindbbbb", false);
    editor.commands.osReplaceAll("pin");
    expect([expandState.isOpen("exfindaaaa"), expandState.isOpen("exfindbbbb")]).toEqual([true, true]);
    expect(editor.state.doc.textContent).toBe("introa hidden pinanother pin");
  });

  it("finds read-only but never replaces", async () => {
    ({ editor } = await makeEditor(doc(p("read me")), { editable: false }));
    editor.commands.osFindSet(opts("me"));
    expect(findKey.getState(editor.state)!.matches.length).toBe(1);
    expect(editor.commands.osReplaceAll("you")).toBe(false);
    expect(editor.commands.osReplaceCurrent("you")).toBe(false);
    expect(editor.state.doc.textContent).toBe("read me");
  });
});
