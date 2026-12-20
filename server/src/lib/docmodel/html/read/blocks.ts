// Textblocks, quotes, code, rules and expands (images: `image.ts`).
import type { Dom, El } from "../arena.ts";
import type { Style } from "../style.ts";
import * as json from "../../json.ts";
import type { JsonObject } from "../../json.ts";
import { Node } from "../../model.ts";
import { parseU64, toAsciiLowercase, trim } from "../../rs.ts";
import { collapse } from "./flow.ts";
import type { Flow } from "./flow.ts";
import { block, container, styleOf } from "./mod.ts";
import type { Ctx, Reader } from "./mod.ts";
import { dataAttrs, fit } from "./own.ts";
import * as word from "./word.ts";

export function paragraph(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const st = styleOf(el);
  const attrs = dataAttrs(el, "paragraph");
  align(el, st, attrs);
  if (st.msoLevel !== undefined) json.set(attrs, word.TAG, word.tag(r.dom, el, st.msoLevel));
  textblock(r, el, ctx, flow, Node.element("paragraph", attrs, []));
}

export function heading(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const st = styleOf(el);
  const attrs = dataAttrs(el, "heading");
  align(el, st, attrs);
  const level = el.name.startsWith("h") ? parseU64(el.name.slice(1)) : undefined;
  json.set(attrs, "level", level ?? 1);
  textblock(r, el, ctx, flow, Node.element("heading", attrs, []));
}

function align(el: El, st: Style, attrs: JsonObject): void {
  const raw = el.attr("align");
  const lower = raw === undefined ? undefined : toAsciiLowercase(raw);
  const legacy = lower === "center" || lower === "right" || lower === "justify" ? lower : undefined;
  const a = st.align ?? legacy;
  if (a !== undefined && !json.has(attrs, "textAlign")) json.set(attrs, "textAlign", a);
}

/** A `<p>`/`<hN>`: its inline content becomes `template` nodes; a textblock inside a textblock just unwraps. */
function textblock(r: Reader, el: El, ctx: Ctx, flow: Flow, template: Node): void {
  if (ctx.inTextblock) {
    block(r, el, ctx, flow);
    return;
  }
  const blocks = r.textblockOf(el.id, ctx, template);
  flow.extend(blocks);
}

export function quote(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  container(r, r.dom.children(el.id), ctx, flow, Node.element("blockquote", dataAttrs(el, "blockquote"), []));
}

export function rule(r: Reader, el: El, _ctx: Ctx, flow: Flow): void {
  const node = r.node("horizontalRule", dataAttrs(el, "horizontalRule"), []);
  flow.block(node);
}

export function code(r: Reader, el: El, _ctx: Ctx, flow: Flow): void {
  codeBlock(r, el, dataAttrs(el, "codeBlock"), flow);
}

/** A code block from `pre`'s text (the trailing break `ProseMirror` adds is not text) and `attrs`. */
export function codeBlock(r: Reader, pre: El, attrs: JsonObject, flow: Flow): void {
  if (!json.has(attrs, "language")) {
    const lang = language(r.dom, pre);
    if (lang !== undefined) json.set(attrs, "language", lang);
  }
  const text = r.rawText(pre.id);
  const content = text.length === 0 ? [] : [Node.text(text, [])];
  const node = r.node("codeBlock", attrs, content);
  flow.block(node);
}

/** `class="language-x"` (or `lang-x`) on the pre or its code, or `data-lang`. */
function language(dom: Dom, el: El): string | undefined {
  const codeEl = dom.childEls(el.id).find((c) => c.name === "code");
  for (const e of codeEl === undefined ? [el] : [el, codeEl]) {
    for (const c of e.classes()) {
      if (c.startsWith("language-")) return c.slice("language-".length);
      if (c.startsWith("lang-")) return c.slice("lang-".length);
    }
  }
  return el.attr("data-lang");
}

/** The first descendant element named `name` (bounded search). */
export function find(dom: Dom, id: number, name: string): El | undefined {
  return findBy(dom, id, (e) => e.name === name);
}

export function findBy(dom: Dom, id: number, pred: (e: El) => boolean): El | undefined {
  const stack: number[] = [...dom.children(id)].toReversed();
  let seen = 0;
  for (;;) {
    const n = stack.pop();
    if (n === undefined) return undefined;
    seen += 1;
    if (seen > 512) return undefined;
    const e = dom.el(n);
    if (e === undefined) continue;
    if (pred(e)) return e;
    const ch = dom.children(n);
    for (let i = ch.length - 1; i >= 0; i--) stack.push(ch[i] as number);
  }
}

/** `<details><summary>`, ours (`div.os-expand` with `span.os-expand-title`) and the older `details[data-type]`. */
export function expand(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const dom = r.dom;
  const summary = dom.childEls(el.id).find((c) => c.name === "summary");
  const attrs = dataAttrs(el, "expand");
  if (!json.has(attrs, "title")) {
    const title = expandTitle(r, el, summary);
    if (title !== undefined) json.set(attrs, "title", fit(title, 500));
  }
  const skipId = summary?.id;
  const ids = dom.children(el.id).filter((c) => c !== skipId);
  container(r, ids, ctx, flow, Node.element("expand", attrs, []));
}

/** The summary's text (exact for ours, folded for pastes) or the view's title (`input` value in the editor). */
function expandTitle(r: Reader, el: El, summary: El | undefined): string | undefined {
  const own = el.attr("data-type") === "expand";
  if (summary !== undefined) {
    const text = r.rawText(summary.id);
    return own ? text : trim(collapse(text));
  }
  const title = findBy(r.dom, el.id, (e) => e.hasClass("os-expand-title"));
  if (title === undefined) return undefined;
  const v = title.name === "input" ? title.attr("value") : undefined;
  return v !== undefined ? v : r.rawText(title.id);
}
