// @vitest-environment jsdom
// Rich feature: commands, input rules and keyboard behaviour against a real editor (jsdom).
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { buildExtensions } from "../../extensions";
import { runCommand } from "../commands";
import type { FeatureCtx } from "../types";
import { feature } from "./index";
import { enterSelectedSource, enterSource, exitDecision, joinDecisionBackward, leaveSource, splitDecision, toggleDecision, toggleTask, unwrapEmptyExpand } from "./keys";
import { registerRichUi } from "./ui";

let editor: Editor | null = null;
let readOnly = false;

const ctx = (): FeatureCtx => ({
  services: {} as FeatureCtx["services"],
  pageId: "p",
  user: { id: "u", name: "U", email: "u@x.com", color: "#fff" },
  readOnly: () => readOnly,
  ui: { openFind() {}, openShortcuts() {}, openLink: () => false },
});

const p = (text?: string): JSONContent => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const doc = (...content: JSONContent[]): JSONContent => ({ type: "doc", content });

function make(content: JSONContent): Editor {
  const el = document.createElement("div");
  document.body.append(el);
  editor = new Editor({ element: el, extensions: buildExtensions({ extra: feature.extensions!(ctx()) }), content });
  return editor;
}

/** Puts the caret right after the first occurrence of `text` (or at its start with `atStart`). */
function caret(ed: Editor, text: string, atStart = false) {
  let at = -1;
  ed.state.doc.descendants((n, pos) => {
    if (at >= 0 || !n.isText) return at < 0;
    const i = n.text!.indexOf(text);
    if (i >= 0) at = pos + i + (atStart ? 0 : text.length);
    return false;
  });
  if (at < 0) throw new Error(`no "${text}"`);
  ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, at)));
}

const caretIn = (ed: Editor, pos: number) => ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, pos)));
/** Top-level block types, without the empty paragraph TrailingNode keeps at the end. */
function types(ed: Editor): string[] {
  const all = ed.getJSON().content!;
  const last = all.at(-1);
  const trailing = last?.type === "paragraph" && !last.content?.length && all.length > 1;
  return (trailing ? all.slice(0, -1) : all).map((n) => n.type);
}
const parentType = (ed: Editor) => ed.state.selection.$from.parent.type.name;

/** Types like a person: each character goes through the input-rule hook. */
function type(ed: Editor, text: string) {
  for (const ch of text) {
    const { from, to } = ed.state.selection;
    const handled = ed.view.someProp("handleTextInput", (f) => f(ed.view, from, to, ch, () => ed.state.tr.insertText(ch, from, to)));
    if (!handled) ed.view.dispatch(ed.state.tr.insertText(ch, from, to));
  }
}

afterEach(() => {
  editor?.destroy();
  editor = null;
  readOnly = false;
});

describe("rich commands", () => {
  it("wraps the paragraph in a panel, and switches the kind inside one", () => {
    const ed = make(doc(p("Hello")));
    caret(ed, "Hel");
    expect(runCommand(ed, "osInsertPanel", "warning")).toBe(true);
    expect(ed.getJSON().content![0]).toMatchObject({ type: "panel", attrs: { kind: "warning" }, content: [{ type: "paragraph" }] });
    expect(ed.commands.osInsertPanel("tip")).toBe(true);
    expect(ed.getJSON().content![0]!.attrs!.kind).toBe("tip");
    expect(ed.getJSON().content!.filter((n) => n.type === "panel")).toHaveLength(1);
  });

  it("defaults to an info panel and wraps in an expand", () => {
    const ed = make(doc(p("A"), p("B")));
    caret(ed, "A");
    ed.commands.osInsertPanel();
    caret(ed, "B");
    ed.commands.osInsertExpand();
    expect(ed.getJSON().content!.slice(0, 2).map((n) => [n.type, n.attrs?.kind ?? n.attrs?.title])).toEqual([["panel", "info"], ["expand", ""]]);
  });

  it("inserts columns at the top level only, with the caret in the first column", () => {
    const ed = make(doc(p("Top"), p()));
    caretIn(ed, ed.state.doc.content.size - 1);
    ed.commands.osInsertColumns(3);
    expect(types(ed)).toEqual(["paragraph", "columns"]);
    expect(ed.state.doc.child(1).childCount).toBe(3);
    expect(ed.state.selection.$from.node(2).type.name).toBe("column");
    ed.commands.osInsertPanel();
    ed.commands.osInsertColumns();
    expect(types(ed)).toEqual(["paragraph", "columns", "columns"]);
    expect(ed.state.doc.child(2).childCount).toBe(2);
  });

  it("puts a table of contents and child pages after the block, with an editable line after", () => {
    const ed = make(doc(p("Intro")));
    caret(ed, "Int");
    ed.commands.osInsertToc();
    expect(ed.getJSON().content!.map((n) => n.type)).toEqual(["paragraph", "toc", "paragraph"]);
    expect(parentType(ed)).toBe("paragraph");
    ed.commands.osInsertChildPages();
    expect(ed.getJSON().content!.map((n) => n.type)).toEqual(["paragraph", "toc", "childPages", "paragraph"]);
    expect(ed.getJSON().content![2]!.attrs).toMatchObject({ pageId: null, depth: 1 });
  });

  it("inserts an include directly with a page id, and needs the picker without one", () => {
    const ed = make(doc(p()));
    const id = "019a8f2e-7c1d-7a3b-9c2e-0123456789ab";
    expect(ed.commands.osInsertInclude(id, "blk1234567")).toBe(true);
    expect(ed.getJSON().content![0]).toMatchObject({ type: "include", attrs: { pageId: id, targetBlockId: "blk1234567" } });
    expect(ed.commands.osInsertInclude()).toBe(false);
    let opened = 0;
    const off = registerRichUi(ed, { openIncludePicker: () => (opened += 1) > 0, focusBar: () => false });
    expect(ed.commands.osInsertInclude()).toBe(true);
    expect(opened).toBe(1);
    off();
  });

  it("math blocks and diagrams take the caret; the diagram starts from a template", () => {
    const ed = make(doc(p()));
    ed.commands.osInsertMathBlock();
    expect(parentType(ed)).toBe("mathBlock");
    caretIn(ed, ed.state.doc.content.size - 1);
    ed.commands.osInsertDiagram();
    expect(parentType(ed)).toBe("diagram");
    const { $from } = ed.state.selection;
    expect($from.parentOffset).toBe($from.parent.content.size);
    expect($from.parent.textContent).toMatch(/^flowchart LR/);
  });

  it("code blocks: converts the paragraph, canonical language, and re-languages the block around the caret", () => {
    const ed = make(doc(p("let x = 1")));
    caret(ed, "let");
    ed.commands.osInsertCodeBlock("ts");
    expect(ed.getJSON().content![0]).toMatchObject({ type: "codeBlock", attrs: { language: "typescript" }, content: [{ text: "let x = 1" }] });
    ed.commands.osInsertCodeBlock("py");
    expect(ed.getJSON().content![0]!.attrs!.language).toBe("python");
    ed.commands.osInsertCodeBlock("text");
    expect(ed.getJSON().content![0]!.attrs!.language).toBeNull();
  });

  it("turns a paragraph into a decision, keeping its text and caret", () => {
    const ed = make(doc(p("Ship it")));
    caret(ed, "Ship");
    ed.commands.osInsertDecision();
    expect(ed.getJSON().content![0]).toMatchObject({ type: "decisionList", content: [{ type: "decisionItem", attrs: { state: "decided" }, content: [{ text: "Ship it" }] }] });
    expect(ed.state.selection.$from.parentOffset).toBe(4);
  });
});

describe("rich input rules", () => {
  it(":::kind + space makes that panel, ::: + space an info panel", () => {
    const ed = make(doc(p(), p()));
    caretIn(ed, 1);
    type(ed, ":::warning ");
    expect(ed.getJSON().content![0]).toMatchObject({ type: "panel", attrs: { kind: "warning" } });
    caretIn(ed, ed.state.doc.content.size - 1);
    type(ed, "::: ");
    expect(ed.getJSON().content!.filter((n) => n.type === "panel").map((n) => n.attrs!.kind)).toEqual(["warning", "info"]);
  });

  it(">> + space makes an expand and $$ + space a math block", () => {
    const ed = make(doc(p(), p()));
    caretIn(ed, 1);
    type(ed, ">> ");
    expect(types(ed)[0]).toBe("expand");
    caretIn(ed, ed.state.doc.content.size - 1);
    type(ed, "$$ ");
    expect(types(ed).at(-1)).toBe("mathBlock");
    expect(ed.state.doc.lastChild!.textContent).toBe("");
  });

  it("does not fire mid-text", () => {
    const ed = make(doc(p("a")));
    caretIn(ed, 2);
    type(ed, " >> ");
    expect(types(ed)).toEqual(["paragraph"]);
  });
});

describe("rich keys", () => {
  it("leaves a math source forward (adding a paragraph at the end) and backward", () => {
    const ed = make(doc(p("Before"), { type: "mathBlock", content: [{ type: "text", text: "x^2" }] }));
    caret(ed, "x^2");
    expect(leaveSource(ed.state, ed.view.dispatch, 1)).toBe(true);
    expect(ed.getJSON().content!.map((n) => n.type)).toEqual(["paragraph", "mathBlock", "paragraph"]);
    expect(ed.state.selection.$from.parent.textContent).toBe("");
    caret(ed, "x^", true);
    leaveSource(ed.state, ed.view.dispatch, -1);
    expect(ed.state.selection.$from.parent.textContent).toBe("Before");
    expect(leaveSource(ed.state, ed.view.dispatch, 1)).toBe(false);
  });

  it("enters an adjacent diagram source from the textblock next to it", () => {
    const ed = make(doc(p("Above"), { type: "diagram", attrs: { kind: "mermaid" }, content: [{ type: "text", text: "graph TD" }] }, p("Below")));
    caret(ed, "Above");
    expect(enterSource(ed.state, ed.view.dispatch, 1)).toBe(true);
    expect(parentType(ed)).toBe("diagram");
    expect(ed.state.selection.$from.parentOffset).toBe(0);
    caret(ed, "Below", true);
    enterSource(ed.state, ed.view.dispatch, -1);
    expect(ed.state.selection.$from.parentOffset).toBe("graph TD".length);
  });

  it("Backspace at the start of an empty expand unwraps it, not a non-empty one", () => {
    const ed = make(doc({ type: "expand", attrs: { title: "T" }, content: [p()] }, { type: "expand", attrs: { title: "U" }, content: [p("x")] }));
    caretIn(ed, 2);
    expect(unwrapEmptyExpand(ed.state, ed.view.dispatch)).toBe(true);
    expect(types(ed)).toEqual(["paragraph", "expand"]);
    caret(ed, "x", true);
    expect(unwrapEmptyExpand(ed.state, ed.view.dispatch)).toBe(false);
  });

  it("decisions: Enter splits, Enter on an empty one leaves, Backspace joins, Mod-Enter toggles", () => {
    const item = (text: string, state = "decided"): JSONContent => ({ type: "decisionItem", attrs: { state }, content: text ? [{ type: "text", text }] : [] });
    const ed = make(doc({ type: "decisionList", content: [item("Use Yjs")] }));
    caret(ed, "Use ");
    expect(splitDecision(ed.state, ed.view.dispatch)).toBe(true);
    expect(ed.state.doc.firstChild!.childCount).toBe(2);
    expect(ed.state.doc.firstChild!.child(1).textContent).toBe("Yjs");
    expect(joinDecisionBackward(ed.state, ed.view.dispatch)).toBe(true);
    expect(ed.state.doc.firstChild!.textContent).toBe("Use Yjs");
    caret(ed, "Use Yjs");
    splitDecision(ed.state, ed.view.dispatch);
    expect(exitDecision(ed.state, ed.view.dispatch, "enter")).toBe(true);
    expect(types(ed)).toEqual(["decisionList", "paragraph"]);
    caret(ed, "Use");
    expect(toggleDecision(ed.state, ed.view.dispatch)).toBe(true);
    expect(ed.state.doc.firstChild!.firstChild!.attrs.state).toBe("undecided");
    caret(ed, "Use", true);
    expect(exitDecision(ed.state, ed.view.dispatch, "backspace")).toBe(true);
    expect(types(ed)[0]).toBe("paragraph");
  });

  it("keyboard-only: Mod-Enter toggles a task; Enter on a selected math block goes into its source", () => {
    const ed = make(doc({ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Ship" }] }] }] }, { type: "mathBlock", content: [{ type: "text", text: "x^2" }] }));
    caret(ed, "Sh");
    expect(toggleTask(ed.state, ed.view.dispatch)).toBe(true);
    expect(ed.state.doc.firstChild!.firstChild!.attrs.checked).toBe(true);
    toggleTask(ed.state, ed.view.dispatch);
    expect(ed.state.doc.firstChild!.firstChild!.attrs.checked).toBe(false);
    const at = ed.state.doc.firstChild!.nodeSize;
    const blocks = ed.state.doc.childCount;
    ed.commands.setNodeSelection(at);
    expect(enterSelectedSource(ed.state, ed.view.dispatch)).toBe(true);
    expect(ed.state.selection.$from.parent.type.name).toBe("mathBlock");
    expect(ed.state.doc.childCount).toBe(blocks);
  });

  it("splitting a decision in the middle keeps both halves in order", () => {
    const ed = make(doc({ type: "decisionList", content: [{ type: "decisionItem", attrs: { state: "undecided" }, content: [{ type: "text", text: "AB" }] }, { type: "decisionItem", attrs: { state: "decided" }, content: [{ type: "text", text: "C" }] }] }));
    caret(ed, "A");
    splitDecision(ed.state, ed.view.dispatch);
    const list = ed.state.doc.firstChild!;
    expect([list.child(0).textContent, list.child(1).textContent, list.child(2).textContent]).toEqual(["A", "B", "C"]);
    expect(list.child(1).attrs.state).toBe("undecided");
  });
});
