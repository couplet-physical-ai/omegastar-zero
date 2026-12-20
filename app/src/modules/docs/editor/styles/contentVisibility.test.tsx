// @vitest-environment jsdom
// Off-screen text blocks skip layout and paint (doc.css).
// The rule takes the same blocks in the static copy and in the editor.
// It leaves alone a block with something that draws past its box.
import "../testing/setup";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render } from "@testing-library/react";
import postcss, { type Rule } from "postcss";
import { DocStatic } from "../DocStatic";
import { newBlockId } from "../../schema/spec";

afterEach(() => cleanup());

/** The rule that sets content-visibility, and the condition it sits under. */
function skipRule(): { selector: string; supports: string; decls: Record<string, string> } {
  const root = postcss.parse(readFileSync(resolve(process.cwd(), "src/modules/docs/editor/styles/doc.css"), "utf8"));
  let found: Rule | null = null;
  root.walkDecls("content-visibility", (d) => void (found = d.parent as Rule));
  const rule = found as Rule | null;
  if (!rule) throw new Error("doc.css sets no content-visibility");
  const decls: Record<string, string> = {};
  rule.walkDecls((d) => void (decls[d.prop] = d.value));
  const at = rule.parent?.type === "atrule" ? (rule.parent as unknown as { name: string; params: string }) : null;
  return { selector: rule.selector, supports: at ? `@${at.name} ${at.params}` : "", decls };
}

const text = (t: string) => [{ type: "text", text: t }];
const para = (t: string) => ({ type: "paragraph", attrs: { blockId: newBlockId() }, content: text(t) });
const item = (t: string) => ({ type: "listItem", attrs: { blockId: newBlockId() }, content: [para(t)] });

const DOC = {
  type: "doc",
  content: [
    para("Pump spec"),
    { type: "heading", attrs: { blockId: newBlockId(), level: 2 }, content: text("Valves") },
    { type: "bulletList", attrs: { blockId: newBlockId() }, content: [item("One"), item("Two")] },
    { type: "orderedList", attrs: { blockId: newBlockId(), start: 1 }, content: [item("First")] },
    { type: "taskList", attrs: { blockId: newBlockId() }, content: [{ type: "taskItem", attrs: { blockId: newBlockId(), checked: false }, content: [para("Check")] }] },
    { type: "blockquote", attrs: { blockId: newBlockId() }, content: [para("Quoted")] },
    { type: "horizontalRule", attrs: { blockId: newBlockId() } },
    { type: "codeBlock", attrs: { blockId: newBlockId(), language: "ts" }, content: text("let a = 1;") },
  ],
};

const topBlocks = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>(".os-doc-body > *")];

describe("off-screen text blocks skip layout and paint", () => {
  it("is set as asked, only where the browser keeps the reader's place (scroll anchoring)", () => {
    const r = skipRule();
    expect(r.decls).toEqual({ "content-visibility": "auto", "contain-intrinsic-size": "auto 2em" });
    expect(r.supports).toBe("@supports (overflow-anchor: auto)");
  });

  it("takes the static copy's paragraphs, headings and plain lists; leaves task lists, quotes, rules and node views", () => {
    const { selector } = skipRule();
    const { container } = render(<DocStatic doc={DOC} width="narrow" />);
    const blocks = topBlocks(container);
    expect(blocks).toHaveLength(DOC.content.length);
    const taken = blocks.filter((b) => b.matches(selector)).map((b) => b.tagName.toLowerCase());
    expect(taken).toEqual(["p", "h2", "ul", "ol"]);
    // Jumps and links find blocks by id as before.
    for (const b of DOC.content) expect(container.querySelector(`[data-block-id="${b.attrs.blockId}"]`), b.type).toBeTruthy();
  });

  it("in the live editor, a block holding someone's caret, a selected node or focus keeps painting past its box", () => {
    const { selector } = skipRule();
    document.body.innerHTML = `<div class="os-doc"><div class="tiptap ProseMirror os-doc-body" contenteditable="true">
      <p data-block-id="a1">Plain</p>
      <p data-block-id="a2">Ada <span class="os-caret"><span class="os-caret-label">Ada</span></span>here</p>
      <p data-block-id="a3">See <span class="os-page-chip ProseMirror-selectednode">Page</span></p>
      <p data-block-id="a4"><span class="os-commenting-at">Commenting</span></p>
      <h3 data-block-id="a5">Title</h3>
      <div class="os-node" data-block-id="a6"><pre>code</pre></div>
      <div class="tableWrapper" data-block-id="a7"><table><tbody><tr><td>x</td></tr></tbody></table></div>
    </div></div>`;
    const taken = topBlocks(document).filter((b) => b.matches(selector)).map((b) => b.dataset.blockId);
    expect(taken).toEqual(["a1", "a5"]);
  });
});
