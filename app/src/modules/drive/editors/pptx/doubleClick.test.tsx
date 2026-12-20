// @vitest-environment happy-dom
//
// A double click on a text box opens it for typing with the caret where the second click landed.
// It does so on a phone layout as on a wide one: the viewer's own rule, which OMZ's options leave alone.
// The viewer does not select the word.
// A word is selected by a double click inside the open text, which the platform handles.
// No rule of OMZ's CSS stops selecting or tapping in the slide or the open text.
// The test has no layout, so the platform's caret lookup is stood in for: ten pixels per character from x = 100.
// Each step waits on the DOM, never on a timer.
import { readFileSync } from "node:fs";

import { PresentationBuilder } from "ooxml-core/pptx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { Awareness } from "y-protocols/awareness";
import * as Y from "yjs";

import type { DriveItem } from "../../types";
import PptxEditor from "./index";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ITEM = { id: "file-1", name: "Plan.pptx", kind: "file", mime_type: "application/vnd.openxmlformats-officedocument.presentationml.presentation" } as unknown as DriveItem;
const TITLE = "Quarterly plan";
const LEFT = 100;
const CHAR = 10;

async function deck(): Promise<Uint8Array> {
  const { handler, data, createSlide } = await PresentationBuilder.create({ creator: "", title: "Sample" });
  data.slides.push(createSlide("Title Slide").addPlaceholder("ctrTitle" as never, TITLE).build());
  return handler.save(data.slides);
}

/** Resolves once `check` holds, looked at on every change of the page. */
function when(check: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const observer = new MutationObserver(() => {
      if (!check()) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true });
    if (check()) {
      observer.disconnect();
      resolve();
    }
  });
}

/** The first text node under `node`. */
function firstText(node: Node): Text | null {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text | null;
}

/** The platform's caret lookup, for a page without layout: inside the open text, ten pixels per character. */
function caretAt(x: number): { offsetNode: Node; offset: number } | null {
  const editor = document.querySelector("[data-inline-editor]");
  const text = editor ? firstText(editor) : null;
  if (!text) return null;
  return { offsetNode: text, offset: Math.max(0, Math.min(text.length, Math.round((x - LEFT) / CHAR))) };
}

/** Puts the stand-in lookup on the page; the returned function takes it off. */
function standInCaretLookup(): () => void {
  Object.defineProperty(document, "caretPositionFromPoint", { value: caretAt, configurable: true, writable: true });
  return () => Reflect.deleteProperty(document, "caretPositionFromPoint");
}

const mounted: Root[] = [];
const undo: (() => void)[] = [];
afterEach(() => {
  for (const root of mounted.splice(0)) act(() => root.unmount());
  while (undo.length) undo.pop()?.();
  document.body.innerHTML = "";
});

async function open(compact: boolean): Promise<HTMLElement> {
  const host = document.createElement("div");
  host.style.width = compact ? "390px" : "1280px";
  host.style.height = compact ? "700px" : "800px";
  document.body.append(host);
  const root = createRoot(host);
  mounted.push(root);
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  awareness.setLocalStateField("user", { id: "u1", name: "Ada Example", color: "#3f6fb5" });
  const bytes = await deck();
  await act(async () =>
    root.render(
      <PptxEditor
        item={ITEM}
        bytes={bytes}
        doc={doc}
        awareness={awareness}
        seeder
        seeded={() => undefined}
        readOnly={false}
        compact={compact}
        setApi={() => undefined}
        setToolbar={() => undefined}
        onChange={() => undefined}
      />,
    ),
  );
  await when(() => host.querySelector(".pptx-editor")?.getAttribute("data-ready") === "true" && titleBox(host) !== null);
  return host;
}

const titleBox = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-pptx-element='true'][data-element-id]")].find((one) => one.textContent?.includes(TITLE)) ?? null;

/** A mouse double click at (x, y), with the events a desktop browser sends, in their order. */
async function doubleClick(target: HTMLElement, x: number, y: number): Promise<void> {
  const at = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0 };
  for (const detail of [1, 2]) {
    await act(async () => {
      target.dispatchEvent(new PointerEvent("pointerdown", { ...at, pointerType: "mouse", pointerId: 1, isPrimary: true, buttons: 1 }));
      target.dispatchEvent(new MouseEvent("mousedown", { ...at, detail, buttons: 1 }));
      target.dispatchEvent(new PointerEvent("pointerup", { ...at, pointerType: "mouse", pointerId: 1, isPrimary: true }));
      target.dispatchEvent(new MouseEvent("mouseup", { ...at, detail }));
      target.dispatchEvent(new MouseEvent("click", { ...at, detail }));
    });
  }
  await act(async () => {
    target.dispatchEvent(new MouseEvent("dblclick", { ...at, detail: 2 }));
  });
}

describe("a double click on a text box", () => {
  for (const compact of [false, true]) {
    it(`opens the text with the caret where it landed, in the ${compact ? "phone" : "wide"} layout`, async () => {
      undo.push(standInCaretLookup());
      const host = await open(compact);
      const box = titleBox(host);
      if (!box) throw new Error("no title box");
      // Mid-word: between "Quart" and "erly".
      const offset = 5;
      await doubleClick(box, LEFT + offset * CHAR, 40);
      await when(() => document.querySelector("[data-inline-editor]") !== null);
      const editor = document.querySelector<HTMLElement>("[data-inline-editor]");
      const selection = document.getSelection();
      expect(editor?.textContent).toContain(TITLE);
      expect(document.activeElement).toBe(editor);
      expect(selection?.isCollapsed).toBe(true);
      expect(selection?.anchorNode).toBe(editor ? firstText(editor) : null);
      expect(selection?.anchorOffset).toBe(offset);
    });
  }
});

describe("OMZ's CSS around the slides editor", () => {
  it("has no rule that stops selecting or tapping in the slide or the open text", async () => {
    const host = await open(true);
    const box = titleBox(host);
    if (!box) throw new Error("no title box");
    await act(async () => box.click());
    await act(async () => box.click());
    await when(() => document.querySelector("[data-inline-editor]") !== null);
    const editor = document.querySelector<HTMLElement>("[data-inline-editor]");
    if (!editor) throw new Error("no open text");
    // The files as they ship: the editor's own, the frame's and the app's controls.
    const files = ["./pptx.css", "../shared/frame.css", "../../../../ui/ui.css"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8"));
    const blocking = /(?:^|[;{\s])(?:-webkit-)?(?:user-select\s*:\s*none|touch-action\s*:\s*(?:none|pan-[a-z-]+|pinch-zoom)|touch-callout\s*:\s*none)/;
    const rules: CSSStyleRule[] = [];
    for (const text of files) {
      const style = document.createElement("style");
      style.textContent = text;
      document.head.append(style);
      for (const rule of style.sheet?.cssRules ?? []) if (rule instanceof CSSStyleRule && blocking.test(rule.style.cssText)) rules.push(rule);
      style.remove();
    }
    // The open text and every element above it, up to the page.
    const chain: Element[] = [];
    for (let at: Element | null = editor; at; at = at.parentElement) chain.push(at);
    const matched = rules.filter((rule) => chain.some((element) => element.matches(rule.selectorText))).map((rule) => rule.selectorText);
    expect(rules.length).toBeGreaterThan(0);
    expect(matched).toEqual([]);
  });
});
