// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it } from "vitest";
import type { Editor } from "@tiptap/core";
import { queryAllows } from "./allow";
import { fakeCommands, makeEditor, press, settle, slashOpen, slashState, textOf, typeText } from "./testkit";

let editor: Editor | null = null;
const open = (o: Parameters<typeof makeEditor>[0] = {}) => (editor = makeEditor(o));
afterEach(() => {
  editor?.destroy();
  editor = null;
});

const para = (text?: string) => ({ type: "paragraph", content: text ? [{ type: "text", text }] : [] });
const doc = (...content: unknown[]) => ({ type: "doc", content }) as never;

async function typed(ed: Editor, text: string) {
  typeText(ed, text);
  await settle();
}

describe("when / opens the slash menu", () => {
  it("opens in an empty doc (the placeholder line) and at the start of a line", async () => {
    const ed = open();
    await typed(ed, "/");
    expect(slashOpen()).toBe(true);
    expect(slashState()?.items.length).toBeGreaterThan(5);
  });

  it("opens mid-line after a space, and filters as you type", async () => {
    const ed = open({ content: doc(para("Some text")) });
    ed.commands.setTextSelection(ed.state.doc.content.size - 1);
    await typed(ed, " /hea");
    expect(slashOpen()).toBe(true);
    expect(slashState()?.query).toBe("hea");
    expect(slashState()?.items[0]!.key).toBe("heading1");
  });

  it("never opens inside a word, a URL or after another slash", async () => {
    const ed = open();
    await typed(ed, "a/b");
    expect(slashOpen()).toBe(false);
    await typed(ed, " https://example.com/x");
    expect(slashOpen()).toBe(false);
    await typed(ed, " //");
    expect(slashOpen()).toBe(false);
  });

  it("never opens in a code block, math block, diagram or inline code", async () => {
    for (const block of ["codeBlock", "mathBlock", "diagram"]) {
      const ed = open({ content: doc({ type: block }) });
      ed.commands.setTextSelection(1);
      await typed(ed, "/");
      expect([block, slashOpen()]).toEqual([block, false]);
      ed.destroy();
    }
    const ed = open({ content: doc({ type: "paragraph", content: [{ type: "text", text: "x ", marks: [{ type: "code" }] }] }) });
    ed.commands.setTextSelection(3);
    await typed(ed, "/");
    expect(slashOpen()).toBe(false);
  });

  it("never opens in read-only mode or for a pasted slash", async () => {
    const ro = open({ readOnly: () => true });
    await typed(ro, "/");
    expect(slashOpen()).toBe(false);
    ro.destroy();
    const ed = open();
    ed.commands.insertContent("/");
    await settle();
    expect(slashOpen()).toBe(false);
  });

  it("does not reopen when the caret comes back to an old /query", async () => {
    const ed = open();
    await typed(ed, "/he");
    expect(slashOpen()).toBe(true);
    ed.commands.setTextSelection(1);
    await settle();
    expect(slashOpen()).toBe(false);
    ed.commands.setTextSelection(4);
    await settle();
    expect(slashOpen()).toBe(false);
  });

  it("Escape keeps the / as text and the menu stays closed while typing on", async () => {
    const ed = open();
    await typed(ed, "/");
    expect(press(ed, "Escape")).toBe(true);
    await settle();
    expect(slashOpen()).toBe(false);
    await typed(ed, "he");
    expect(slashOpen()).toBe(false);
    expect(textOf(ed)).toBe("/he");
  });

  it("closes when Backspace deletes the /", async () => {
    const ed = open();
    await typed(ed, "/h");
    ed.commands.deleteRange({ from: 2, to: 3 });
    await settle();
    expect(slashOpen()).toBe(true);
    ed.commands.deleteRange({ from: 1, to: 2 });
    await settle();
    expect(slashOpen()).toBe(false);
  });

  it("allows spaces while something matches, and closes on a leading space or no match", async () => {
    const ed = open({ extra: [fakeCommands(["osInsertPanel"], [])] });
    await typed(ed, "/info pa");
    expect(slashOpen()).toBe(true);
    expect(slashState()?.items[0]!.key).toBe("panel-info");
    await typed(ed, "nel and then some words");
    expect(slashOpen()).toBe(false);
    const ed2 = open();
    await typed(ed2, "/ x");
    expect(slashOpen()).toBe(false);
    ed2.destroy();
  });
});

describe("query rules", () => {
  const any = () => true;
  const none = () => false;
  it("treats '/ ' as a literal slash and keeps spaces only while something matches", () => {
    expect(queryAllows("", none)).toBe(true);
    expect(queryAllows("xyz", none)).toBe(true);
    expect(queryAllows(" info", any)).toBe(false);
    expect(queryAllows("info  panel", any)).toBe(false);
    expect(queryAllows("info panel", any)).toBe(true);
    expect(queryAllows("info panel", none)).toBe(false);
    expect(queryAllows("x".repeat(40), any)).toBe(false);
  });
});
