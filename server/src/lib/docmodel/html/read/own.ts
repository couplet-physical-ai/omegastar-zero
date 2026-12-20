// Our own vocabulary read back exactly as `toHtml` writes it: `DocStatic` views (`os-<type>` classes) and the older
// `data-type` elements, with node attrs as kebab-case `data-*`.
import type { El } from "../arena.ts";
import { kebab } from "../tags.ts";
import * as json from "../../json.ts";
import type { Json, JsonObject } from "../../json.ts";
import { Mark, Node } from "../../model.ts";
import { cleanAttrs } from "../../repair.ts";
import { schema } from "../../schema.ts";
import type { AttrSpec, AttrType } from "../../schema.ts";
import { parseBool, parseU64, trim } from "../../rs.ts";
import { asWrittenPasted } from "../../urls.ts";
import * as atoms from "./atoms.ts";
import * as blocks from "./blocks.ts";
import type { Flow } from "./flow.ts";
import * as image from "./image.ts";
import * as lists from "./lists.ts";
import { block, container } from "./mod.ts";
import type { Ctx, Handler, Reader } from "./mod.ts";
import * as table from "./table.ts";
import * as views from "./views.ts";

export type Attrs = JsonObject;

let HANDLERS: readonly (readonly [string, Handler])[] | undefined;

/** Built on first use: the handlers live in modules that import this one. */
function handlers(): readonly (readonly [string, Handler])[] {
  HANDLERS ??= [
    ["taskList", lists.taskList],
    ["decisionList", lists.decisionList],
    ["taskItem", block],
    ["decisionItem", block],
    ["panel", panel],
    ["expand", blocks.expand],
    ["columns", columns],
    ["column", block],
    ["codeBlock", views.code],
    ["table", table.wrapper],
    ["image", image.figure],
    ["file", atoms.block],
    ["embed", atoms.block],
    ["linkCard", atoms.block],
    ["toc", atoms.block],
    ["childPages", atoms.block],
    ["include", atoms.block],
    ["mathBlock", views.source],
    ["diagram", views.source],
    ["pageLink", atoms.inline],
    ["entityLink", atoms.inline],
    ["mention", atoms.inline],
    ["date", atoms.inline],
    ["status", atoms.inline],
    ["emoji", atoms.inline],
    ["math", atoms.inline],
  ];
  return HANDLERS;
}

/** Node types the older `data-type` vocabulary names (codeBlock and table never carried one). */
const DATA_TYPES: readonly string[] = [
  "taskList",
  "decisionList",
  "taskItem",
  "decisionItem",
  "panel",
  "expand",
  "columns",
  "column",
  "image",
  "file",
  "embed",
  "linkCard",
  "toc",
  "childPages",
  "include",
  "mathBlock",
  "diagram",
  "pageLink",
  "entityLink",
  "mention",
  "date",
  "status",
  "emoji",
  "math",
];

/** Tags that are marks (`<mark>` reads `data-color`). */
const MARK_TAGS: readonly (readonly [string, string])[] = [
  ["b", "bold"],
  ["strong", "bold"],
  ["i", "italic"],
  ["em", "italic"],
  ["u", "underline"],
  ["ins", "underline"],
  ["s", "strike"],
  ["del", "strike"],
  ["strike", "strike"],
  ["code", "code"],
  ["kbd", "code"],
  ["samp", "code"],
  ["tt", "code"],
  ["sub", "subscript"],
  ["sup", "superscript"],
  ["mark", "highlight"],
];

/** The node type an element of our vocabulary stands for: its `data-type`, else its `DocStatic` view class. */
export function kind(el: El): string | undefined {
  const t = el.attr("data-type");
  if (t !== undefined) return DATA_TYPES.find((n) => n === t);
  return views.kind(el);
}

export function handler(el: El): Handler | undefined {
  const k = kind(el);
  if (k === undefined) return undefined;
  for (const [n, h] of handlers()) if (n === k) return h;
  return undefined;
}

/** The mark an element applies to its content: `a[href]`, a mark tag or `span[data-type=textColor]`. */
export function tagMark(el: El): Mark | undefined {
  if (el.attr("data-type") === "textColor") return mark(el, "textColor");
  if (kind(el) !== undefined || isDocsWrapper(el)) return undefined;
  if (el.name === "a") {
    const href = el.attr("href");
    return href === undefined ? undefined : link(href);
  }
  const found = MARK_TAGS.find(([t]) => t === el.name);
  return found === undefined ? undefined : mark(el, found[1]);
}

/** Google Docs wraps a whole paste in `<b style="font-weight:normal" id="docs-internal-guid-…">`. */
function isDocsWrapper(el: El): boolean {
  return el.name === "b" && (el.attr("id")?.startsWith("docs-internal-guid") ?? false);
}

function mark(el: El, k: string): Mark | undefined {
  const found = schema().mark(k);
  if (found === undefined) return undefined;
  const spec = found[1];
  const attrs = cleanAttrs(spec.attrs, readAttrs(el, spec.attrs));
  return new Mark(k, attrs);
}

/** A link mark when `href` (without surrounding ASCII whitespace) passes the schema's URL rule. */
export function link(href: string): Mark | undefined {
  const h = asWrittenPasted(href);
  const found = schema().mark("link");
  if (found === undefined) return undefined;
  const given: JsonObject = {};
  json.set(given, "href", h);
  const attrs = cleanAttrs(found[1].attrs, given);
  return json.asStr(json.get(attrs, "href")) !== undefined ? new Mark("link", attrs) : undefined;
}

/** Every attr of node `kind` found as `data-<kebab-name>` on `el`. */
export function dataAttrs(el: El, k: string): Attrs {
  const found = schema().node(k);
  return found === undefined ? {} : readAttrs(el, found[1].attrs);
}

function readAttrs(el: El, specs: readonly AttrSpec[]): Attrs {
  const out: Attrs = {};
  for (const a of specs) {
    const raw = el.attr(`data-${kebab(a.name)}`);
    const v = raw === undefined ? undefined : parseValue(a.kind, raw);
    if (v !== undefined) json.set(out, a.name, v);
  }
  return out;
}

function parseValue(k: AttrType, raw: string): Json | undefined {
  switch (k) {
    case "integer":
    case "number":
      return json.parseNumber(trim(raw));
    case "boolean":
      return parseBool(raw);
    case "integerArray":
      return intList(raw);
    case "url":
      return asWrittenPasted(raw);
    case "string":
    case "enum":
    case "uuid":
    case "date":
      return raw;
  }
}

function intList(raw: string): Json | undefined {
  const items: Json[] = [];
  const parts = raw.split(",");
  const n = Math.min(parts.length, 1000);
  for (let i = 0; i < n; i++) {
    const v = parseU64(trim(parts[i] as string));
    if (v === undefined) return undefined;
    items.push(v);
  }
  return items;
}

/** Clean attrs for node `kind`, or `undefined` when a required attr is missing or invalid. */
export function complete(k: string, attrs: Attrs): Attrs | undefined {
  const found = schema().node(k);
  if (found === undefined) return undefined;
  const spec = found[1];
  const cleaned = cleanAttrs(spec.attrs, attrs);
  return spec.missingRequired(cleaned) === undefined ? cleaned : undefined;
}

/** `s` cut to `max` UTF-16 units (the schema's `maxLength` unit). */
export function fit(s: string, max: number): string {
  let used = 0;
  let end = 0;
  for (const c of s) {
    used += c.length;
    if (used > max) break;
    end += c.length;
  }
  return end === s.length ? s : s.slice(0, end);
}

/** `div.os-panel` (its head is decoration, its body a plain div) or the older `div[data-type=panel]`. */
function panel(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  container(r, r.dom.children(el.id), ctx, flow, Node.element("panel", dataAttrs(el, "panel"), []));
}

/** Two or three `column`s directly in the doc; anything else keeps only the content. */
function columns(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const cols = r.dom.childEls(el.id).filter((c) => c.attr("data-type") === "column");
  if (ctx.depth !== 2 || cols.length < 2 || cols.length > 3) {
    block(r, el, ctx, flow);
    return;
  }
  const inner = ctx.deeper(2);
  const content = cols.map((c) => {
    const bs = r.blocksOf(c.id, inner);
    return r.node("column", dataAttrs(c, "column"), bs);
  });
  const node = r.node("columns", dataAttrs(el, "columns"), content);
  flow.block(node);
}
