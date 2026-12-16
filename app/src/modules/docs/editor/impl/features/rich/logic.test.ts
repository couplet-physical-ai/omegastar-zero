// @vitest-environment jsdom
// Rich feature logic without UI: column width math and transforms, include guard, languages, emoji, highlighter ranges.
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { buildExtensions } from "../../extensions";
import { includeGuard, MAX_INCLUDE_DEPTH } from "../../../views/blocks";
import { excerpt } from "../../../views/include";
import { activePreset, dragBoundary, normalizeWidths, presetWidths, setCount, storedWidths, unwrapColumns, unwrappedPos } from "./columns";
import { CodeHighlight, codeHighlightKey, kickHighlighting, type Highlighter } from "./codeHighlight";
import { RichCommands } from "./commands";
import { canonicalLanguage } from "./languages";
import { languageItems } from "./CodeMenu";
import { cleanEmoji } from "./PanelMenu";
import { blockChoices } from "./IncludePicker";
import { boundaryAt, boundaryX } from "./ColumnHandles";

describe("column widths", () => {
  it("normalizes nulls and junk to shares of 100", () => {
    expect(normalizeWidths([null, null])).toEqual([50, 50]);
    expect(normalizeWidths([20, null, null]).map(Math.round)).toEqual([20, 40, 40]);
    expect(normalizeWidths([30, 30]).map(Math.round)).toEqual([50, 50]);
    expect(normalizeWidths([Number.NaN, -4, null]).map(Math.round)).toEqual([33, 33, 33]);
  });

  it("drags a boundary and keeps both neighbours at 15% or more", () => {
    expect(dragBoundary([50, 50], 0, 30)).toEqual([30, 70]);
    expect(dragBoundary([50, 50], 0, 5)).toEqual([15, 85]);
    expect(dragBoundary([50, 50], 0, 99)).toEqual([85, 15]);
    expect(dragBoundary([30, 40, 30], 1, 90)).toEqual([30, 55, 15]);
    expect(dragBoundary([30, 40, 30], 2, 50)).toEqual([30, 40, 30]);
  });

  it("stores null for equal layouts and recognises presets", () => {
    expect(storedWidths([50, 50])).toEqual([null, null]);
    expect(storedWidths(presetWidths([1, 2]))).toEqual([33.3, 66.7]);
    expect(activePreset(2, [33.3, 66.7])).toBe("1:2");
    expect(activePreset(3, [25, 50, 25])).toBe("1:2:1");
    expect(activePreset(2, [40, 60])).toBeNull();
  });

  it("maps pointer x to the boundary percent and back", () => {
    const geo = { row: { left: 100, width: 524 } as DOMRect, gapPx: 24 };
    const at = boundaryAt(geo, 2, 0, boundaryX(geo, 2, 0, [30, 70]));
    expect(Math.round(at)).toBe(30);
  });
});

const p = (text?: string): JSONContent => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const col = (...content: JSONContent[]): JSONContent => ({ type: "column", attrs: { width: null }, content });
let editor: Editor | null = null;

function make(content: JSONContent, extra = [RichCommands]): Editor {
  const el = document.createElement("div");
  document.body.append(el);
  editor = new Editor({ element: el, extensions: buildExtensions({ extra }), content });
  return editor;
}

afterEach(() => {
  editor?.destroy();
  editor = null;
});

describe("column transforms", () => {
  const layout = (): JSONContent => ({ type: "doc", content: [{ type: "columns", content: [col(p("A")), col(p("B")), col(p("C"))] }] });

  it("3 → 2 moves the last column's blocks into the one before; 2 → 3 adds an empty column", () => {
    const ed = make(layout());
    ed.view.dispatch(setCount(ed.state.tr, 0, ed.state.doc.firstChild!, 2));
    const cols = ed.state.doc.firstChild!;
    expect(cols.childCount).toBe(2);
    expect(cols.child(1).textContent).toBe("BC");
    expect(cols.child(1).childCount).toBe(2);
    ed.view.dispatch(setCount(ed.state.tr, 0, ed.state.doc.firstChild!, 3));
    expect(ed.state.doc.firstChild!.childCount).toBe(3);
    expect(ed.state.doc.firstChild!.child(2).textContent).toBe("");
  });

  it("unwraps into blocks in reading order and keeps the caret on its letter", () => {
    const ed = make(layout());
    const cols = ed.state.doc.firstChild!;
    let at = -1;
    ed.state.doc.descendants((n, pos) => (n.isText && n.text === "B" ? ((at = pos + 1), false) : true));
    expect(unwrappedPos(0, cols, at)).toBe(at - 4);
    ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, at)));
    ed.view.dispatch(unwrapColumns(ed.state.tr, 0, cols));
    expect(ed.getJSON().content!.slice(0, 3).map((n) => (n as JSONContent).content?.[0]?.text)).toEqual(["A", "B", "C"]);
    expect(ed.state.selection.$from.parent.textContent).toBe("B");
    expect(ed.state.selection.$from.parentOffset).toBe(1);
  });
});

describe("include guard", () => {
  it("refuses no page, a page already on the chain, and more than two levels", () => {
    expect(includeGuard(["p"], null)).toBe("missing");
    expect(includeGuard(["p"], "p")).toBe("cycle");
    expect(includeGuard(["p", "a"], "p")).toBe("cycle");
    expect(includeGuard(["p", "a"], "b")).toBeNull();
    expect(includeGuard(["p", "a", "b"], "c")).toBe("deep");
    expect(MAX_INCLUDE_DEPTH).toBe(2);
    expect(includeGuard([], "a")).toBeNull();
  });

  it("excerpts one block at any depth, the whole page without one", () => {
    const doc = { type: "doc", content: [{ type: "panel", attrs: { blockId: "pn1" }, content: [{ type: "paragraph", attrs: { blockId: "deep1" } }] }] };
    expect(excerpt(doc, null)).toBe(doc);
    expect(excerpt(doc, "deep1")).toEqual({ type: "doc", content: [{ type: "paragraph", attrs: { blockId: "deep1" } }] });
    expect(excerpt(doc, "gone")).toBeNull();
    expect(excerpt(null, null)).toBeNull();
  });

  it("lists the top-level blocks a page offers to include", () => {
    const doc = { type: "doc", content: [{ type: "heading", attrs: { blockId: "h1", level: 2 }, content: [{ type: "text", text: "Setup" }] }, { type: "bulletList", attrs: { blockId: "l1" }, content: [{ type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] }, { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "two" }] }] }] }, { type: "toc", attrs: { blockId: null } }] };
    expect(blockChoices(doc)).toEqual([
      { id: "h1", type: "heading", label: "Setup", level: 2 },
      { id: "l1", type: "bulletList", label: "one two", level: undefined },
    ]);
  });
});

describe("languages and emoji", () => {
  it("canonicalises aliases and plain text", () => {
    expect(canonicalLanguage("TS")).toBe("typescript");
    expect(canonicalLanguage("c++")).toBe("cpp");
    expect(canonicalLanguage("yml")).toBe("yaml");
    expect(canonicalLanguage("plaintext")).toBeNull();
    expect(canonicalLanguage("")).toBeNull();
    expect(canonicalLanguage("brainfuck")).toBe("brainfuck");
    expect(canonicalLanguage("not ok!")).toBeNull();
  });

  it("filters the picker and keeps an unknown stored language visible", () => {
    expect(languageItems("pyth", "python")[0]).toMatchObject({ id: "python", checked: true });
    expect(languageItems("rs", null)[0]!.id).toBe("rust");
    expect(languageItems("", "cobol")[0]).toMatchObject({ id: "cobol", checked: true });
    expect(languageItems("", null)[0]).toMatchObject({ id: null, label: "Plain text", checked: true });
  });

  it("accepts emoji only", () => {
    expect(cleanEmoji(" 🚀 ")).toBe("🚀");
    expect(cleanEmoji("⚠️")).toBe("⚠️");
    expect(cleanEmoji("abc")).toBeNull();
    expect(cleanEmoji("")).toBeNull();
  });
});

describe("code highlighting decorations", () => {
  const code = (text: string, language = "rust"): JSONContent => ({ type: "codeBlock", attrs: { language }, content: [{ type: "text", text }] });
  const highlighted: string[] = [];
  const ready = new Set<string>(["rust"]);
  const stub: Highlighter = {
    isReady: (l) => ready.has(l),
    hasGrammar: () => true,
    ensure: async (l) => (ready.add(l), true),
    spans: (_l, text) => (highlighted.push(text), [{ from: 0, to: Math.min(2, text.length), cls: "hljs-keyword" }]),
  };
  const hl = (ed: Editor) => codeHighlightKey.getState(ed.state)!;

  it("waits for the kick, then highlights every block once", () => {
    highlighted.length = 0;
    const ed = make({ type: "doc", content: [code("fn a"), p("text"), code("fn b")] }, [RichCommands, CodeHighlight.configure({ highlighter: stub })]);
    expect(hl(ed).decos.find()).toHaveLength(0);
    kickHighlighting(ed.view);
    expect(hl(ed).decos.find()).toHaveLength(2);
    expect(highlighted).toEqual(["fn a", "fn b"]);
  });

  it("re-highlights only the code block an edit touched", () => {
    const ed = make({ type: "doc", content: [code("fn a"), p("text"), code("fn b")] }, [RichCommands, CodeHighlight.configure({ highlighter: stub })]);
    kickHighlighting(ed.view);
    highlighted.length = 0;
    const second = ed.state.doc.child(2);
    const end = ed.state.doc.child(0).nodeSize + ed.state.doc.child(1).nodeSize + second.nodeSize - 1;
    ed.view.dispatch(ed.state.tr.insertText("x", end));
    expect(highlighted).toEqual(["fn bx"]);
    expect(hl(ed).touched).toBe(1);
    highlighted.length = 0;
    ed.view.dispatch(ed.state.tr.insertText("y", 9));
    expect(highlighted).toEqual([]);
    expect(hl(ed).decos.find()).toHaveLength(2);
    const first = hl(ed).decos.find(0, 6)[0];
    expect([first!.from, first!.to]).toEqual([1, 3]);
  });

  it("maps decorations through edits before a block, and re-highlights on a language change", () => {
    const ed = make({ type: "doc", content: [p("intro"), code("fn a")] }, [RichCommands, CodeHighlight.configure({ highlighter: stub })]);
    kickHighlighting(ed.view);
    ed.view.dispatch(ed.state.tr.insertText("!!", 1));
    const d = hl(ed).decos.find()[0];
    expect(d!.from).toBe(ed.state.doc.firstChild!.nodeSize + 1);
    highlighted.length = 0;
    ed.view.dispatch(ed.state.tr.setNodeMarkup(ed.state.doc.firstChild!.nodeSize, undefined, { ...ed.state.doc.lastChild!.attrs, language: null }));
    expect(hl(ed).decos.find()).toHaveLength(0);
    expect(highlighted).toEqual([]);
  });

  it("loads a missing grammar, then highlights the blocks in that language", async () => {
    ready.delete("python");
    const ed = make({ type: "doc", content: [code("def f", "python")] }, [RichCommands, CodeHighlight.configure({ highlighter: stub })]);
    kickHighlighting(ed.view);
    expect(hl(ed).missing).toEqual(["python"]);
    await new Promise((r) => setTimeout(r, 0));
    expect(hl(ed).decos.find()).toHaveLength(1);
  });
});
