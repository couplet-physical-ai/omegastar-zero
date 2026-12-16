// @vitest-environment jsdom
import "../../../testing/setup";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NodeSelection } from "@tiptap/pm/state";
import { align, clearFormatting, setHighlight, setTextColor, toggleHighlight } from "./actions";
import { shouldShowBubble, type BubbleEnv } from "./bubble/rules";
import { doc, key, link, makeEditor, marksOf, para, text } from "./testkit";

let cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup.forEach((fn) => fn());
  cleanup = [];
  document.querySelectorAll("[data-os-editor-layer]").forEach((el) => el.remove());
});

function setup(o: Parameters<typeof makeEditor>[0]) {
  const made = makeEditor(o);
  cleanup.push(made.destroy);
  return made;
}

const content = doc(para(text("Hello "), link("docs", "https://docs.example.com/"), text(" world")));

describe("Mod-K rule", () => {
  it("opens the link form with a bare caret too, and claims the key even when no form can open", () => {
    const { editor, storage } = setup({ content });
    storage.openLink = vi.fn(() => true);
    editor.commands.setTextSelection(2);
    expect(key(editor, "k", { ctrl: true })).toBe(true);
    expect(storage.openLink).toHaveBeenCalledTimes(1);
    storage.openLink = null;
    expect(key(editor, "k", { ctrl: true })).toBe(true);
  });
  it("opens the link form with a selection", () => {
    const { editor, storage } = setup({ content });
    storage.openLink = vi.fn(() => true);
    editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(key(editor, "k", { ctrl: true })).toBe(true);
    expect(storage.openLink).toHaveBeenCalledTimes(1);
  });
  it("opens it with the caret inside or at the end of a link", () => {
    const { editor, storage } = setup({ content });
    storage.openLink = vi.fn(() => true);
    editor.commands.setTextSelection(9);
    expect(key(editor, "k", { ctrl: true })).toBe(true);
    editor.commands.setTextSelection(11);
    expect(key(editor, "k", { ctrl: true })).toBe(true);
    expect(storage.openLink).toHaveBeenCalledTimes(2);
  });
  it("leaves it to the app read-only, and opens no form over a node selection", () => {
    const ro = setup({ content, readOnly: true });
    ro.storage.openLink = vi.fn(() => true);
    ro.editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(key(ro.editor, "k", { ctrl: true })).toBe(false);
    const { editor, storage } = setup({ content: doc(para(text("a")), { type: "horizontalRule" }, para(text("b"))) });
    storage.openLink = vi.fn(() => true);
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, 3)));
    expect(key(editor, "k", { ctrl: true })).toBe(true);
    expect(storage.openLink).not.toHaveBeenCalled();
  });
  it("registers ctx.ui.openLink for the API", () => {
    const { ctx, storage } = setup({ content });
    storage.openLink = vi.fn(() => true);
    expect(ctx.ui.openLink()).toBe(true);
  });
});

describe("colours, alignment and clear formatting", () => {
  it("sets and removes text colour and highlight tokens", () => {
    const { editor } = setup({ content });
    editor.commands.setTextSelection({ from: 1, to: 6 });
    setTextColor(editor, "red");
    setHighlight(editor, "teal");
    expect(marksOf(editor, "Hello")).toEqual(expect.arrayContaining([{ type: "textColor", attrs: { color: "red" } }, { type: "highlight", attrs: { color: "teal" } }]));
    setTextColor(editor, null);
    setHighlight(editor, null);
    expect(marksOf(editor, "Hello")).toEqual([]);
  });
  it("Mod-Shift-H toggles the last highlight colour", () => {
    const { editor, storage } = setup({ content });
    storage.highlight = "green";
    editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(key(editor, "h", { ctrl: true, shift: true })).toBe(true);
    expect(marksOf(editor, "Hello")).toEqual([{ type: "highlight", attrs: { color: "green" } }]);
    toggleHighlight(editor, "green");
    expect(marksOf(editor, "Hello")).toEqual([]);
  });
  it("aligns with Google Docs' Mod-Shift-J/R/L, leaves Mod-Shift-E to the app; left is stored as null", () => {
    const { editor } = setup({ content });
    editor.commands.setTextSelection(2);
    expect(key(editor, "e", { ctrl: true, shift: true })).toBe(false);
    expect(key(editor, "j", { ctrl: true, shift: true })).toBe(true);
    expect(editor.state.doc.firstChild?.attrs.textAlign).toBe("justify");
    key(editor, "r", { ctrl: true, shift: true });
    expect(editor.state.doc.firstChild?.attrs.textAlign).toBe("right");
    align(editor, "left");
    expect(editor.state.doc.firstChild?.attrs.textAlign).toBeNull();
  });
  it("clear formatting removes styles but keeps links", () => {
    const { editor } = setup({ content: doc(para(text("bold", [{ type: "bold" }, { type: "textColor", attrs: { color: "red" } }]), link("x", "https://x.example.com/"))) });
    editor.commands.selectAll();
    clearFormatting(editor);
    expect(marksOf(editor, "bold")).toEqual([]);
    expect(marksOf(editor, "x")).toEqual([{ type: "link", attrs: { href: "https://x.example.com/" } }]);
  });
});

describe("selection bubble visibility", () => {
  const env = (storage: BubbleEnv["storage"], o: Partial<BubbleEnv> = {}): BubbleEnv => ({ storage, canComment: false, pointerDown: false, ownFocus: true, ...o });

  it("shows for a settled text selection only", () => {
    const { editor, storage } = setup({ content });
    editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(shouldShowBubble(editor, env(storage))).toBe(true);
    expect(shouldShowBubble(editor, env(storage, { pointerDown: true }))).toBe(false);
    editor.commands.setTextSelection(3);
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
  });
  it("never over whitespace, code blocks or node selections", () => {
    const { editor, storage } = setup({ content: doc(para(text("a   b")), { type: "codeBlock", content: [text("let x = 1")] }, { type: "horizontalRule" }, para(text("c"))) });
    editor.commands.setTextSelection({ from: 2, to: 5 });
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
    editor.commands.setTextSelection({ from: 8, to: 12 });
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
    editor.view.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize)));
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
  });
  it("steps aside for the link form, other popovers and a dismissed (quiet) selection", () => {
    const { editor, storage } = setup({ content });
    editor.commands.setTextSelection({ from: 1, to: 6 });
    storage.linkFormOpen = true;
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
    storage.linkFormOpen = false;
    const handle = document.createElement("div");
    handle.className = "os-blk-handle";
    handle.setAttribute("data-os-editor-layer", "");
    document.body.appendChild(handle);
    expect(shouldShowBubble(editor, env(storage))).toBe(true);
    handle.remove();
    const other = document.createElement("div");
    other.setAttribute("data-os-editor-layer", "");
    other.setAttribute("data-os-popover", "");
    document.body.appendChild(other);
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
    other.remove();
    storage.quiet = { from: 1, to: 6 };
    expect(shouldShowBubble(editor, env(storage))).toBe(false);
    editor.commands.setTextSelection({ from: 1, to: 5 });
    expect(shouldShowBubble(editor, env(storage))).toBe(true);
    expect(storage.quiet).toBeNull();
  });
  it("read-only: only when the app takes comments", () => {
    const { editor, storage } = setup({ content, readOnly: true });
    editor.commands.setTextSelection({ from: 1, to: 6 });
    expect(shouldShowBubble(editor, env(storage, { ownFocus: false }))).toBe(false);
    expect(shouldShowBubble(editor, env(storage, { ownFocus: false, canComment: true }))).toBe(true);
  });
});
