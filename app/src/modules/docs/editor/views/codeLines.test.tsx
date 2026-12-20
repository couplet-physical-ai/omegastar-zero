// @vitest-environment jsdom
// A code block's line numbers sit on the first row of their line, in static paint and in the live editor. jsdom has no
// layout, so the test lays code out the way a browser wraps it: `cols` characters a row, PITCH pixels a row.
import "../testing/setup";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import type { Editor } from "@tiptap/core";
import { DocStatic } from "../DocStatic";
import DocEditorImpl from "../impl/DocEditorImpl";
import { pmSchema } from "../../schema/pm";
import type { DocServices } from "../types";

const PITCH = 20;
const TOP = 103;
let cols = 40;

/** Five lines: the second wraps, the third is empty, the last is the empty line after a trailing newline. */
const LINES = ["fn main() {", `    let long = ${"x".repeat(80)};`, "", "}", ""];
const TEXT = LINES.join("\n");
const code = (blockId: string, wrap: boolean) => ({
  type: "codeBlock",
  attrs: { blockId, language: "rust", title: null, wrap, lineNumbers: true },
  content: [{ type: "text", text: TEXT }],
});
const DOC = { type: "doc", content: [code("cb1aaaaaaa", false), code("cb2aaaaaaa", true)] };

const rowsOf = (line: string) => Math.max(1, Math.ceil(line.length / cols));

/** The row character `at` of `text` lands on; past the end is the trailing break's row. */
function rowAt(text: string, at: number): number {
  let row = 0;
  let start = 0;
  for (const line of text.split("\n")) {
    if (at <= start + line.length) return row + Math.min(rowsOf(line) - 1, Math.floor((at - start) / cols));
    row += rowsOf(line);
    start += line.length + 1;
  }
  return row;
}

/** The code element's text and where `node`'s offset `at` falls in it. */
function locate(node: Node, at: number): [string, number] | null {
  const el = node.parentElement?.closest("code");
  if (!el) return null;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let text = "";
  let found = -1;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === node) found = text.length + at;
    text += (n as Text).data;
  }
  return [text, found < 0 ? text.length : found];
}

const rectList = (rects: DOMRect[]) => Object.assign(rects, { item: (i: number) => rects[i] ?? null }) as unknown as DOMRectList;
const top = (row: number) => TOP + row * PITCH;

function layOut() {
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    const hit = locate(this.startContainer, this.startOffset);
    if (!hit) return rectList([]);
    const [text, at] = hit;
    const row = rowAt(text, at);
    const glyph = new DOMRect(10, top(row), 8, 14);
    // As Chrome does, a character that starts a line after the first also lists a zero-width box on the row before.
    return rectList(at > 0 && text[at - 1] === "\n" ? [new DOMRect(60, top(row - 1), 0, 14), glyph] : [glyph]);
  });
  const box = Element.prototype.getBoundingClientRect;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.tagName !== "BR" || !this.parentElement?.closest("code")) return box.call(this);
    const [text] = locate(this, 0) ?? [""];
    return new DOMRect(10, top(rowAt(text, text.length)), 0, 14);
  });
}

/** Inline elements the views render. A browser never reports a resize for an inline box. */
const INLINE = new Set(["CODE", "SPAN", "A"]);

/** Stands in for the browser's ResizeObserver; `resize()` reports every observed block box as resized. */
class FakeResizeObserver {
  static all: FakeResizeObserver[] = [];
  boxes = new Set<Element>();
  constructor(private cb: ResizeObserverCallback) {
    FakeResizeObserver.all.push(this);
  }
  observe(el: Element) {
    this.boxes.add(el);
  }
  unobserve(el: Element) {
    this.boxes.delete(el);
  }
  disconnect() {
    this.boxes.clear();
  }
  fire() {
    const blocks = [...this.boxes].filter((target) => !INLINE.has(target.tagName));
    this.cb(blocks.map((target) => ({ target }) as ResizeObserverEntry), this as unknown as ResizeObserver);
  }
}

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};
const resize = async (to: number) => {
  cols = to;
  act(() => FakeResizeObserver.all.forEach((o) => o.fire()));
  await settle();
};

/** Each number's offset below the block's first row, per code block. */
function offsets(root: ParentNode): string[][] {
  return [...root.querySelectorAll(".os-code-lines")].map((g) =>
    [...g.children].map((s) => {
      const st = (s as HTMLElement).style;
      return st.position === "absolute" && st.visibility !== "hidden" ? st.marginTop : `unplaced ${st.cssText}`;
    }),
  );
}
const px = (rows: number[]) => rows.map((r) => `${r * PITCH}px`);

beforeAll(() => vi.stubGlobal("ResizeObserver", FakeResizeObserver));
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  vi.restoreAllMocks();
  cols = 40;
});

describe("code block line numbers", () => {
  it("leave the markup as written when nothing is laid out", async () => {
    const r = render(<DocStatic doc={DOC} width="narrow" />);
    await settle();
    const spans = [...r.container.querySelectorAll(".os-code-lines > span")];
    expect(spans).toHaveLength(LINES.length * 2);
    expect(spans.filter((s) => s.hasAttribute("style"))).toEqual([]);
    r.unmount();
  });

  it("number each line on its first row in static paint, stored wrap on or off, and move when the width changes", async () => {
    layOut();
    const r = render(<DocStatic doc={DOC} width="narrow" />);
    await settle();
    // Rows at 40 a row: line 1 on row 0, line 2 on rows 1 to 3 (2 and 3 carry no number), then rows 4, 5 and 6.
    expect(offsets(r.container)).toEqual([px([0, 1, 4, 5, 6]), px([0, 1, 4, 5, 6])]);
    await resize(20);
    // At 20 a row line 2 takes rows 1 to 5.
    expect(offsets(r.container)).toEqual([px([0, 1, 6, 7, 8]), px([0, 1, 6, 7, 8])]);
    r.unmount();
  });

  it("follow edits and resizes in the live editor", async () => {
    layOut();
    const ydoc = new Y.Doc();
    prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: [code("cb1aaaaaaa", false)] }, ydoc.getXmlFragment("default"));
    const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
    const services = { openLink: () => {} } as unknown as DocServices;
    const r = render(
      <DocEditorImpl ydoc={ydoc} awareness={new Awareness(ydoc)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />,
    );
    await settle();
    const pm = r.container.querySelector(".ProseMirror") as HTMLElement & { editor: Editor };
    expect(offsets(pm)).toEqual([px([0, 1, 4, 5, 6])]);
    // A new line after line 1, and line 1 grows to two rows.
    const end = 1 + LINES[0]!.length;
    act(() => pm.editor.view.dispatch(pm.editor.state.tr.insertText(`${"y".repeat(30)}\nz`, end)));
    await settle();
    expect(offsets(pm)).toEqual([px([0, 2, 3, 6, 7, 8])]);
    await resize(60);
    // At 60 a row line 1 (41 characters) and line 3 (96) take one and two rows.
    expect(offsets(pm)).toEqual([px([0, 1, 2, 4, 5, 6])]);
    r.unmount();
    await settle();
  });
});
