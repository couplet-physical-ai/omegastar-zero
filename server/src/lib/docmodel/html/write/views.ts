// Block node views with content or derived output: panel, expand, decision, code, math, diagram, toc, child
// pages, include (the editor's `views/blocks.tsx`, minus controls and icons).
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import { codeText } from "./code.ts";
import { content } from "./inline.ts";
import { u64Str } from "./mod.ts";
import type { W } from "./mod.ts";

/** Panel kinds and their labels (the editor's `PANEL_META`). */
const PANELS: readonly (readonly [string, string])[] = [
  ["info", "Info"],
  ["note", "Note"],
  ["tip", "Tip"],
  ["warning", "Warning"],
  ["error", "Error"],
  ["success", "Success"],
];

/** Most table-of-contents entries in one page (every `toc` block repeats the outline). */
const TOC_BUDGET = 5_000;

/** `mathBlock` / `diagram`: view class, output element, placeholder. */
export interface Source {
  readonly class: string;
  readonly outTag: string;
  readonly outClass: string;
  readonly empty: string;
}

export const MATH: Source = {
  class: "os-mathblock",
  outTag: "span",
  outClass: "os-math-src",
  empty: "Empty equation",
};
export const DIAGRAM: Source = {
  class: "os-diagram",
  outTag: "pre",
  outClass: "os-diagram-src",
  empty: "Empty diagram",
};

export function panel(w: W, n: Node): void {
  const kind = n.attrStr("kind") ?? "info";
  const label = PANELS.find(([k]) => k === kind)?.[1] ?? "Info";
  w.view("div", n, "div", "os-panel");
  w.attr("data-kind", kind);
  w.blockId(n);
  w.raw(' role="note"');
  w.attr("aria-label", label);
  w.dataAttrs(n, ["kind"]);
  w.raw('><div class="os-panel-head"><span class="os-panel-glyph" aria-hidden="true">');
  w.text(n.attrStr("emoji") ?? "");
  w.raw('</span><span class="os-panel-label">');
  w.raw(label);
  w.raw('</span></div><div class="os-panel-body"><div>');
  w.children(n);
  w.raw("</div></div>");
  w.endView("div", "div");
}

/** Closed as in the editor; open in the standalone page (no script can toggle it there). */
export function expand(w: W, n: Node): void {
  const open = w.opts.standalone;
  w.view("div", n, "div", open ? "os-expand is-open" : "os-expand");
  w.blockId(n);
  w.dataAttrs(n, ["title"]);
  w.raw('><div class="os-expand-head"><button type="button" class="os-expand-toggle"');
  w.raw(open ? ' aria-expanded="true" aria-label="Collapse">' : ' aria-expanded="false" aria-label="Expand">');
  w.raw('</button><span class="os-expand-title">');
  w.text(n.attrStr("title") ?? "");
  w.raw(open ? '</span></div><div class="os-expand-body"><div>' : CLOSED_BODY);
  w.children(n);
  w.raw("</div></div>");
  w.endView("div", "div");
}

const CLOSED_BODY = '</span></div><div class="os-expand-body" style="display:none"><div>';

/** `li.node-decisionItem > div.os-decision[data-state] > span.os-decision-glyph + div.os-decision-body`. */
export function decisionItem(w: W, n: Node): void {
  const state = n.attrStr("state") ?? "decided";
  w.view("li", n, "div", "os-decision");
  w.attr("data-state", state);
  w.blockId(n);
  w.dataAttrs(n, ["state"]);
  const label = state === "decided" ? "Decided" : "Undecided";
  w.raw('><span class="os-decision-glyph" role="img"');
  w.attr("aria-label", label);
  w.raw('></span><div class="os-decision-body"><div>');
  content(w, n.content);
  w.raw("</div></div>");
  w.endView("li", "div");
}

/** `mathBlock` / `diagram`: the source as the rendered output's fallback, plus the hidden `pre.os-source`. */
export function source(w: W, n: Node, s: Source): void {
  const text = n.plainText();
  w.view("div", n, "div", s.class);
  w.blockId(n);
  w.dataAttrs(n, []);
  w.raw('><div class="');
  w.raw(s.class);
  w.raw('-out">');
  if (text === "") {
    w.raw('<span class="os-placeholder">');
    w.raw(s.empty);
    w.raw("</span>");
  } else {
    outSource(w, s, text);
  }
  w.raw('</div><pre class="os-source is-collapsed"><code><div>');
  codeText(w, text);
  w.raw("</div></code></pre>");
  w.endView("div", "div");
}

function outSource(w: W, s: Source, text: string): void {
  w.raw("<");
  w.raw(s.outTag);
  w.attr("class", s.outClass);
  w.raw(">");
  if (s.outTag === "pre" && text.startsWith("\n")) {
    w.raw("\n");
  }
  w.text(text);
  w.raw("</");
  w.raw(s.outTag);
  w.raw(">");
}

/** One outline entry: blockId, level, text. */
type Entry = readonly [string, number, string];

/** The headings of the document (blockId, level, text), computed once per render. */
export class Toc {
  outline: Entry[] | undefined = undefined;
  used = 0;

  static default(): Toc {
    return new Toc();
  }
}

/** `nav.os-toc > ol > li[style=padding-left:Npx] > a[href=#h-id]`, entries between `minLevel` and `maxLevel`. */
export function toc(w: W, n: Node): void {
  const level = (k: string, d: number): number => json.asU64(json.get(n.attrs, k)) ?? d;
  const min = level("minLevel", 1);
  const max = level("maxLevel", 3);
  w.toc.outline ??= outline(w.doc.root());
  const all = w.toc.outline;
  const room = Math.max(TOC_BUDGET - w.toc.used, 0);
  const entries: Entry[] = [];
  for (const e of all) {
    if (entries.length >= room) break;
    if (e[1] >= min && e[1] <= max) entries.push(e);
  }
  w.toc.used += entries.length;
  w.view("div", n, "nav", "os-toc");
  w.raw(' aria-label="Table of contents"');
  w.blockId(n);
  w.dataAttrs(n, []);
  w.raw(">");
  if (entries.length === 0) {
    w.raw('<span class="os-placeholder">Headings you add appear here</span>');
  } else {
    tocList(w, entries);
  }
  w.endView("div", "nav");
}

function tocList(w: W, entries: readonly Entry[]): void {
  let base = Infinity;
  for (const [, l] of entries) base = Math.min(base, l);
  if (base === Infinity) base = 1;
  w.raw("<ol>");
  for (const [id, level, text] of entries) {
    w.raw("<li");
    w.attr("style", `padding-left:${u64Str(Math.max(level - base, 0) * 16)}px`);
    w.raw("><a");
    w.attr("href", `#h-${id}`);
    w.raw(">");
    w.text(text === "" ? "Untitled heading" : text);
    w.raw("</a></li>");
  }
  w.raw("</ol>");
}

/** Headings with a block id in document order; text is their text nodes only (the editor's `staticOutline`). */
function outline(root: Node): Entry[] {
  const out: Entry[] = [];
  const stack: Node[] = [root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n.type !== "heading") {
      for (let i = n.content.length - 1; i >= 0; i--) stack.push(n.content[i] as Node);
      continue;
    }
    const id = n.blockId();
    if (id !== undefined) {
      const level = json.asU64(json.get(n.attrs, "level")) ?? 1;
      const parts: string[] = [];
      for (const c of n.content) if (c.text !== undefined) parts.push(c.text);
      out.push([id, level, parts.join("")]);
    }
  }
  return out;
}

/** The server knows no child pages: the editor's empty state. */
export function childPages(w: W, n: Node): void {
  w.view("div", n, "nav", "os-children");
  w.raw(' aria-label="Child pages"');
  w.blockId(n);
  w.dataAttrs(n, []);
  w.raw('><span class="os-placeholder">No child pages yet</span>');
  w.endView("div", "nav");
}

/**
 * `div.os-include > div.os-include-head > a[href]` (the page title) `+ span.os-include-part`, and an empty
 * `div.os-include-body` (the server does not inline the other page).
 */
export function include(w: W, n: Node): void {
  const page = n.attrStr("pageId");
  const target = n.attrStr("targetBlockId");
  w.view("div", n, "div", "os-include");
  w.blockId(n);
  w.dataAttrs(n, []);
  w.raw('><div class="os-include-head"><a');
  if (page !== undefined) {
    const url = w.pageUrl(page, target);
    w.hrefLocal(url);
  }
  w.raw(">");
  const title = (page === undefined ? undefined : w.pageTitle(page)) ?? "Included page";
  w.text(title);
  w.raw("</a>");
  if (target !== undefined) {
    w.raw('<span class="os-include-part">one block</span>');
  }
  w.raw('</div><div class="os-include-body"></div>');
  w.endView("div", "div");
}
