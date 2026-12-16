// DOM specs shared by the live editor (toDOM/renderHTML) and DocStatic, so both paint the same DOM.
import type { DOMOutputSpec } from "@tiptap/pm/model";

type Attrs = Record<string, unknown>;
type Spec = (attrs: Attrs) => DOMOutputSpec;

/** Renderers pass schema-checked attrs (`schema/check.ts`); these guards hold even if one forgets. */
const s = (v: unknown): string | undefined => (typeof v === "string" ? v || undefined : typeof v === "number" || typeof v === "boolean" ? String(v) : undefined);
const clampInt = (v: unknown, min: number, max: number, d: number): number => (Number.isInteger(v) ? Math.min(max, Math.max(min, v as number)) : d);
const ALIGN = new Set(["left", "center", "right", "justify"]);
const alignOf = (v: unknown) => (ALIGN.has(v as string) ? (v as string) : undefined);
const flexOf = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);

/** Attributes every blockId node writes: `data-block-id` (+ `id="h-…"` on headings for native anchors). */
export function blockAttrs(attrs: Attrs, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  const id = s(attrs.blockId);
  if (id) out["data-block-id"] = id;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined) out[k] = v;
  return out;
}

function textBlockAttrs(attrs: Attrs, extra: Record<string, string | undefined> = {}): Record<string, string> {
  const indent = clampInt(attrs.indent, 0, 8, 0);
  const align = alignOf(attrs.textAlign);
  return blockAttrs(attrs, {
    ...extra,
    "data-indent": indent > 0 ? String(indent) : undefined,
    style: align ? `text-align: ${align}` : undefined,
  });
}

const LEVELS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

export const NODE_DOM: Record<string, Spec> = {
  paragraph: (a) => ["p", textBlockAttrs(a), 0],
  heading: (a) => {
    const level = clampInt(a.level, 1, 6, 1);
    const id = s(a.blockId);
    return [LEVELS[level - 1]!, textBlockAttrs(a, { id: id ? `h-${id}` : undefined }), 0];
  },
  bulletList: (a) => ["ul", blockAttrs(a), 0],
  orderedList: (a) => {
    const start = clampInt(a.start, 0, 999999, 1);
    return ["ol", blockAttrs(a, { start: start !== 1 ? String(start) : undefined, type: s(a.type) }), 0];
  },
  listItem: (a) => ["li", blockAttrs(a), 0],
  taskList: (a) => ["ul", blockAttrs(a, { "data-type": "taskList" }), 0],
  decisionList: (a) => ["ul", blockAttrs(a, { "data-type": "decisionList" }), 0],
  blockquote: (a) => ["blockquote", blockAttrs(a), 0],
  horizontalRule: (a) => ["hr", blockAttrs(a)],
  tableRow: () => ["tr", 0],
  tableCell: (a) => ["td", cellAttrs(a), 0],
  tableHeader: (a) => ["th", cellAttrs(a), 0],
  columns: (a) => ["div", blockAttrs(a, { "data-type": "columns", class: "os-columns" }), 0],
  column: (a) => {
    const w = flexOf(a.width);
    return ["div", { "data-type": "column", class: "os-column", ...(w ? { "data-width": String(w), style: `flex: ${w} 1 0%` } : {}) }, 0];
  },
  hardBreak: () => ["br"],
};

export function cellAttrs(a: Attrs): Record<string, string> {
  const out: Record<string, string> = {};
  const colspan = clampInt(a.colspan, 1, 1000, 1);
  const rowspan = clampInt(a.rowspan, 1, 65534, 1);
  if (colspan !== 1) out.colspan = String(colspan);
  if (rowspan !== 1) out.rowspan = String(rowspan);
  if (Array.isArray(a.colwidth) && a.colwidth.length && a.colwidth.every(Number.isInteger)) out["data-colwidth"] = a.colwidth.join(",");
  const bg = s(a.background);
  if (bg) out["data-background"] = bg;
  return out;
}

export const MARK_DOM: Record<string, Spec> = {
  bold: () => ["strong", 0],
  italic: () => ["em", 0],
  underline: () => ["u", 0],
  strike: () => ["s", 0],
  code: () => ["code", 0],
  link: (a) => ["a", { href: s(a.href) ?? "", target: "_blank", rel: "noopener noreferrer nofollow" }, 0],
  textColor: (a) => ["span", { "data-type": "textColor", "data-color": s(a.color) ?? "gray" }, 0],
  highlight: (a) => ["mark", { "data-color": s(a.color) ?? "yellow" }, 0],
  subscript: () => ["sub", 0],
  superscript: () => ["sup", 0],
};

/** Lookups by a document's type name: own entries only (a node named "constructor" is unknown, not Object). */
export const nodeDom = (type: string): Spec | undefined => (Object.hasOwn(NODE_DOM, type) ? NODE_DOM[type] : undefined);
export const markDom = (type: string): Spec | undefined => (Object.hasOwn(MARK_DOM, type) ? MARK_DOM[type] : undefined);

/** Content width class for the page width (narrow | wide | full). */
export const widthClass = (w: string): string => `os-doc--${w === "wide" || w === "full" ? w : "narrow"}`;
