// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { doc, makeEditor, p, press, shape, type } from "./testkit";
import { emphasisPattern } from "./rules";

let editor: Editor;
afterEach(() => editor?.destroy());

async function typed(text: string) {
  ({ editor } = await makeEditor());
  editor.commands.focus("end");
  type(editor, text);
  return editor;
}

const first = (e: Editor) => e.state.doc.firstChild!;
const text = (t: string, marks?: string[]) => (marks ? { type: "text", text: t, marks } : { type: "text", text: t });

describe("block input rules", () => {
  it.each([
    ["# ", 1],
    ["### ", 3],
    ["###### ", 6],
  ])("%j makes a heading", async (src, level) => {
    await typed(`${src}Title`);
    expect(first(editor).type.name).toBe("heading");
    expect(first(editor).attrs.level).toBe(level);
    expect(first(editor).textContent).toBe("Title");
  });

  it.each(["- ", "* ", "+ "])("%j makes a bulleted list", async (src) => {
    await typed(`${src}item`);
    const [list] = (shape(editor) as { content: unknown[] }).content;
    expect(list).toEqual({ type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [text("item")] }] }] });
  });

  it.each([
    ["1. ", 1],
    ["5. ", 5],
    ["1) ", 1],
    ["3) ", 3],
  ])("%j makes a numbered list that keeps its start", async (src, start) => {
    await typed(`${src}x`);
    expect(first(editor).type.name).toBe("orderedList");
    expect(first(editor).attrs.start).toBe(start);
  });

  it.each([
    ["[] ", false],
    ["[ ] ", false],
    ["[x] ", true],
    ["[X] ", true],
    ["- [ ] ", false],
    ["- [x] ", true],
    ["* [ ] ", false],
    ["1. [ ] ", false],
  ])("%j makes a task (never a literal [ ])", async (src, checked) => {
    await typed(`${src}buy sand`);
    const list = first(editor);
    expect(list.type.name).toBe("taskList");
    expect(list.firstChild!.attrs.checked).toBe(checked);
    expect(list.textContent).toBe("buy sand");
  });

  it("makes quotes, code blocks with a language and rules", async () => {
    await typed("> quoted");
    expect(first(editor).type.name).toBe("blockquote");
    editor.destroy();
    await typed("```ts ");
    expect(first(editor).type.name).toBe("codeBlock");
    expect(first(editor).attrs.language).toBe("ts");
    editor.destroy();
    await typed("```C++ ");
    expect(first(editor).attrs.language).toBe("c++");
    editor.destroy();
    await typed("```\n");
    expect(first(editor).type.name).toBe("codeBlock");
    editor.destroy();
    await typed("---");
    expect(first(editor).type.name).toBe("horizontalRule");
    editor.destroy();
    await typed("*** ");
    expect(first(editor).type.name).toBe("horizontalRule");
  });
});

describe("mark input rules (CommonMark flanking)", () => {
  it.each([
    ["**bold** ", "bold", "bold"],
    ["__bold__ ", "bold", "bold"],
    ["*it* ", "italic", "it"],
    ["_it_ ", "italic", "it"],
    ["~~gone~~ ", "strike", "gone"],
    ["`code` ", "code", "code"],
    ["==hi== ", "highlight", "hi"],
  ])("%j applies %s", async (src, mark, inner) => {
    await typed(`a ${src}`);
    const marked: string[] = [];
    first(editor).forEach((n) => n.marks.forEach((m) => n.text === inner && marked.push(m.type.name)));
    expect(marked).toEqual([mark]);
    expect(first(editor).textContent).toBe(`a ${inner} `);
  });

  it.each(["2 * 3 * 4", "snake_case_word", "a ** b ** c", "x __ y __ z", "~~ a ~~", "== x =="])("%j stays plain text", async (src) => {
    await typed(src);
    expect(shape(editor)).toEqual({ type: "doc", content: [{ type: "paragraph", content: [text(src)] }] });
  });

  it("finds flanked runs in pasted text and skips unflanked ones", () => {
    const re = emphasisPattern("*", true);
    expect([..."2 * 3 * 4 and *yes*".matchAll(re)].map((m) => m[2])).toEqual(["yes"]);
  });

  it("does not run inside code blocks", async () => {
    ({ editor } = await makeEditor(doc({ type: "codeBlock", attrs: {}, content: [] })));
    editor.commands.focus("start");
    type(editor, "# **x** - ");
    expect(first(editor).type.name).toBe("codeBlock");
    expect(first(editor).textContent).toBe("# **x** - ");
  });
});

describe("undo right after a rule", () => {
  it("Mod-z (Collaboration undo) gives back the typed text", async () => {
    ({ editor } = await makeEditor(doc(p()), { ydoc: true }));
    editor.commands.focus("end");
    type(editor, "# ");
    expect(first(editor).type.name).toBe("heading");
    expect(press(editor, "z", "Mod")).toBe(true);
    expect(shape(editor)).toEqual({ type: "doc", content: [{ type: "paragraph", content: [text("# ")] }] });
  });

  it("Backspace gives back the typed text, also after the blockId plugin appended a transaction", async () => {
    ({ editor } = await makeEditor(doc(p())));
    editor.commands.focus("end");
    type(editor, "- ");
    expect(first(editor).type.name).toBe("bulletList");
    press(editor, "Backspace");
    expect(shape(editor)).toEqual({ type: "doc", content: [{ type: "paragraph", content: [text("- ")] }] });
    type(editor, "**b**");
    expect(first(editor).textContent).toBe("- b");
    press(editor, "Backspace");
    expect(first(editor).textContent).toBe("- **b**");
  });

  it("a later edit ends the undo window", async () => {
    ({ editor } = await makeEditor(doc(p())));
    editor.commands.focus("end");
    type(editor, "# a");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2)));
    expect(editor.commands.osUndoInputRule()).toBe(false);
    expect(first(editor).type.name).toBe("heading");
  });
});
