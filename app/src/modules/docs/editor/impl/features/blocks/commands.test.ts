// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import { blockIds, doc, makeEditor, p, press, tick, type Json } from "./testkit";
import { bus } from "./bus";

let editor: Editor;
afterEach(() => editor?.destroy());

const ID = (n: number) => `blk${String(n).padStart(7, "0")}`;
const item = (text: string, id: string, extra: Json[] = []): Json => ({ type: "listItem", attrs: { blockId: id }, content: [p(text, { blockId: `${id}p` }), ...extra] });
const list = (type: string, id: string, ...items: Json[]): Json => ({ type, attrs: { blockId: id }, content: items });
const names = (e: Editor) => {
  const out: string[] = [];
  e.state.doc.forEach((n) => out.push(n.type.name));
  return out;
};
const texts = (e: Editor) => {
  const out: string[] = [];
  e.state.doc.forEach((n) => out.push(n.textContent));
  return out;
};
const caretIn = (e: Editor, text: string) => {
  let pos = -1;
  e.state.doc.descendants((n, at) => {
    if (pos < 0 && n.isTextblock && n.textContent === text) pos = at + 1;
  });
  e.view.dispatch(e.state.tr.setSelection(TextSelection.create(e.state.doc, pos)));
};
const posOf = (e: Editor, id: string) => {
  let pos = -1;
  e.state.doc.descendants((n, at) => {
    if (n.attrs.blockId === id) pos = at;
  });
  return pos;
};

describe("osTurnInto", () => {
  it("turns a paragraph into a heading and back, keeping its blockId, indent and alignment", async () => {
    ({ editor } = await makeEditor(doc(p("Title", { blockId: ID(1), indent: 2, textAlign: "center" }), p("x", { blockId: ID(2) }))));
    caretIn(editor, "Title");
    expect(editor.commands.osTurnInto("heading", { level: 2 })).toBe(true);
    const h = editor.state.doc.firstChild!;
    expect([h.type.name, h.attrs.level, h.attrs.blockId, h.attrs.indent, h.attrs.textAlign]).toEqual(["heading", 2, ID(1), 2, "center"]);
    editor.commands.osTurnInto("paragraph");
    expect([editor.state.doc.firstChild!.type.name, editor.state.doc.firstChild!.attrs.blockId]).toEqual(["paragraph", ID(1)]);
  });

  it("converts between list kinds in place and lifts out of lists for headings", async () => {
    ({ editor } = await makeEditor(doc(list("bulletList", ID(1), item("one", ID(2)), item("two", ID(3))))));
    caretIn(editor, "two");
    editor.commands.osTurnInto("orderedList");
    expect(names(editor)[0]).toBe("orderedList");
    expect(editor.state.doc.firstChild!.childCount).toBe(2);
    editor.commands.osTurnInto("taskList");
    expect(editor.state.doc.firstChild!.type.name).toBe("taskList");
    caretIn(editor, "two");
    editor.commands.osTurnInto("heading", { level: 1 });
    expect(names(editor).slice(0, 2)).toEqual(["taskList", "heading"]);
    expect(texts(editor).slice(0, 2)).toEqual(["one", "two"]);
  });

  it("wraps in a quote or panel, swaps the wrapper kind, and unwraps to text", async () => {
    ({ editor } = await makeEditor(doc(p("a", { blockId: ID(1) }), p("b", { blockId: ID(2) }))));
    caretIn(editor, "a");
    editor.commands.osTurnInto("blockquote");
    expect(names(editor)).toEqual(["blockquote", "paragraph"]);
    const quoteId = editor.state.doc.firstChild!.attrs.blockId;
    caretIn(editor, "a");
    editor.commands.osTurnInto("panel", { kind: "tip" });
    const panel = editor.state.doc.firstChild!;
    expect([panel.type.name, panel.attrs.kind, panel.attrs.blockId]).toEqual(["panel", "tip", quoteId]);
    caretIn(editor, "a");
    editor.commands.osTurnInto("paragraph");
    expect(names(editor)).toEqual(["paragraph", "paragraph"]);
    expect(editor.state.doc.firstChild!.attrs.blockId).toBe(ID(1));
  });

  it("merges several selected paragraphs into one code block", async () => {
    ({ editor } = await makeEditor(doc(p("const a = 1", { blockId: ID(1) }), p("const b = 2", { blockId: ID(2) }), p("after"))));
    const end = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize - 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1, end)));
    editor.commands.osTurnInto("codeBlock", { language: "ts" });
    const code = editor.state.doc.firstChild!;
    expect([code.type.name, code.textContent, code.attrs.language, code.attrs.blockId]).toEqual(["codeBlock", "const a = 1\nconst b = 2", "ts", ID(1)]);
  });

  it("refuses unknown kinds", async () => {
    ({ editor } = await makeEditor());
    expect(editor.commands.osTurnInto("table")).toBe(false);
    expect(editor.commands.osTurnInto("nope")).toBe(false);
  });
});

describe("osDuplicateBlock / osDeleteBlock / osMoveBlock", () => {
  it("duplicates after the block with fresh blockIds (nested ones too) and the caret in the copy", async () => {
    ({ editor } = await makeEditor(doc(list("bulletList", ID(1), item("one", ID(2), [list("bulletList", ID(4), item("deep", ID(5)))])), p("end", { blockId: ID(3) }))));
    expect(editor.commands.osDuplicateBlock(0)).toBe(true);
    expect(names(editor)).toEqual(["bulletList", "bulletList", "paragraph"]);
    const ids = blockIds(editor);
    expect(new Set(ids).size).toBe(ids.length);
    expect(editor.state.doc.firstChild!.attrs.blockId).toBe(ID(1));
    expect(editor.state.selection.from).toBeGreaterThan(editor.state.doc.firstChild!.nodeSize);
  });

  it("duplicates a list item inside its list", async () => {
    ({ editor } = await makeEditor(doc(list("bulletList", ID(1), item("one", ID(2)), item("two", ID(3))))));
    caretIn(editor, "one");
    editor.commands.osDuplicateBlock();
    expect(editor.state.doc.firstChild!.childCount).toBe(3);
    expect(editor.state.doc.firstChild!.child(1).textContent).toBe("one");
  });

  it("deletes a block; an only list item takes its list; the last block leaves an empty paragraph", async () => {
    ({ editor } = await makeEditor(doc(p("a", { blockId: ID(1) }), list("bulletList", ID(2), item("solo", ID(3))), p("b", { blockId: ID(4) }))));
    editor.commands.osDeleteBlock(posOf(editor, ID(3)));
    expect(names(editor)).toEqual(["paragraph", "paragraph"]);
    editor.commands.osDeleteBlock(0);
    editor.commands.osDeleteBlock(0);
    expect(names(editor)).toEqual(["paragraph"]);
    expect(editor.state.doc.textContent).toBe("");
  });

  it("moves a block up and down among its siblings, keeping ids and the caret", async () => {
    ({ editor } = await makeEditor(doc(p("a", { blockId: ID(1) }), p("b", { blockId: ID(2) }), p("c", { blockId: ID(3) }))));
    caretIn(editor, "b");
    expect(editor.commands.osMoveBlock("up")).toBe(true);
    expect(texts(editor)).toEqual(["b", "a", "c"]);
    expect(editor.state.selection.$from.parent.textContent).toBe("b");
    const said = () => editor.view.dom.nextElementSibling?.textContent?.trim();
    expect(editor.view.dom.nextElementSibling?.getAttribute("aria-live")).toBe("polite");
    expect(said()).toBe(`Moved Normal text up, position 1 of ${editor.state.doc.childCount}`);
    expect(press(editor, "ArrowDown", "Mod-Shift")).toBe(true);
    expect(said()).toBe(`Moved Normal text down, position 2 of ${editor.state.doc.childCount}`);
    expect(press(editor, "ArrowDown", "Mod-Shift")).toBe(true);
    expect(texts(editor).slice(0, 3)).toEqual(["a", "c", "b"]);
    expect(blockIds(editor).slice(0, 3)).toEqual([ID(1), ID(3), ID(2)]);
    expect(editor.commands.osMoveBlock("down", posOf(editor, ID(2)))).toBe(editor.state.doc.childCount > 3);
    expect(editor.commands.osMoveBlock("up", 0)).toBe(false);
  });

  it("a block dropped from a drag is announced like a keyboard move (the drop transaction PM makes)", async () => {
    ({ editor } = await makeEditor(doc(p("a", { blockId: ID(1) }), p("b", { blockId: ID(2) }), p("c", { blockId: ID(3) }))));
    const { view } = editor;
    const from = posOf(editor, ID(3));
    const sel = NodeSelection.create(view.state.doc, from);
    view.dragging = { slice: sel.content(), move: true, node: sel } as unknown as typeof view.dragging;
    view.someProp("handleDOMEvents", (h) => h.drop?.(view, new Event("drop") as DragEvent));
    const tr = view.state.tr;
    sel.replace(tr);
    tr.insert(0, sel.node).setSelection(NodeSelection.create(tr.doc, 0));
    view.dispatch(tr.setMeta("uiEvent", "drop"));
    expect(texts(editor).slice(0, 3)).toEqual(["c", "a", "b"]);
    expect(view.dom.nextElementSibling?.textContent?.trim()).toBe(`Moved Normal text up, position 1 of ${editor.state.doc.childCount}`);
  });

  it("a moved block keeps its blockId through Yjs, as a second client sees it", async () => {
    const one = await makeEditor(doc(p("a", { blockId: ID(1) }), p("b", { blockId: ID(2) }), p("c", { blockId: ID(3) })), { ydoc: true });
    editor = one.editor;
    const two = await makeEditor(doc(), { ydoc: one.ydoc });
    editor.commands.osMoveBlock("down", 0);
    await tick();
    expect(blockIds(two.editor).slice(0, 3)).toEqual([ID(2), ID(1), ID(3)]);
    expect(blockIds(editor).slice(0, 3)).toEqual([ID(2), ID(1), ID(3)]);
    two.editor.destroy();
  });
});

describe("keymap", () => {
  it("Alt-Enter opens the block menu; Mod-Alt-m is left to comments", async () => {
    ({ editor } = await makeEditor(doc(p("x"))));
    let opened = 0;
    bus(editor).openBlockMenu = () => (opened += 1) > 0;
    expect(press(editor, "Enter", "Alt")).toBe(true);
    expect(press(editor, "m", "Mod-Alt")).toBe(false);
    expect(opened).toBe(1);
  });

  it("Mod-Alt-1..6 toggle headings (lifting out of lists) and Mod-Alt-0 makes text", async () => {
    ({ editor } = await makeEditor(doc(list("bulletList", ID(1), item("x", ID(2))))));
    caretIn(editor, "x");
    expect(press(editor, "1", "Mod-Alt")).toBe(true);
    expect(names(editor)[0]).toBe("heading");
    press(editor, "1", "Mod-Alt");
    expect(names(editor)[0]).toBe("paragraph");
    press(editor, "3", "Mod-Alt");
    expect(editor.state.doc.firstChild!.attrs.level).toBe(3);
    press(editor, "0", "Mod-Alt");
    expect(names(editor)[0]).toBe("paragraph");
  });

  it("Tab indents paragraphs, Shift-Tab outdents, and Tab in a list never leaves the editor", async () => {
    ({ editor } = await makeEditor(doc(p("x", { blockId: ID(1) }), list("bulletList", ID(2), item("first", ID(3))))));
    caretIn(editor, "x");
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.doc.firstChild!.attrs.indent).toBe(1);
    expect(press(editor, "Tab", "Shift")).toBe(true);
    expect(editor.state.doc.firstChild!.attrs.indent).toBe(0);
    expect(press(editor, "Tab", "Shift")).toBe(false);
    caretIn(editor, "first");
    expect(press(editor, "Tab")).toBe(true);
    expect(editor.state.doc.child(1).firstChild!.firstChild!.attrs.indent).toBe(0);
  });
});
