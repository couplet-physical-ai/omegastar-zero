// JSON → React, producing the same DOM the live editor produces (toDOM specs, node-view wrappers, PM's textblock hacks).
import { cloneElement, createElement, Fragment, isValidElement, useState, type MouseEvent, type ReactElement, type ReactNode } from "react";
import type { DOMOutputSpec } from "@tiptap/pm/model";
import { markDom, nodeDom } from "../dom";
import { viewOf } from "../views/registry";
import { colStyle, COPY_CSV_TEXT, fitRows, rowSpans, MAX_COLUMNS, moreRowsText, pagePlan, showTableText, shownTables, tableFrame, tableWrapperAttrs, type CellWidth, type Painted } from "../tableDom";
import { taskItemLabel } from "../a11y";
import { linkAllowed } from "../../schema/url";
import { markAttrs, nodeAttrs } from "../../schema/check";
import { TOO_DEEP } from "../../schema/yjson";
import { TEXTBLOCKS } from "../textblocks";

export interface JNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: JNode[];
  marks?: JMark[];
  text?: string;
  /** Version diff state (DocDiff only): rendered as `data-diff` on the node's element. */
  diff?: string;
}
export interface JMark {
  type: string;
  attrs?: Record<string, unknown>;
}

const VOID = new Set(["br", "hr", "img", "input", "col"]);

function cssToObject(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of css.split(";")) {
    const i = part.indexOf(":");
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k || !v) continue;
    out[k.startsWith("--") ? k : k.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())] = v;
  }
  return out;
}

const RENAME: Record<string, string> = { class: "className", colspan: "colSpan", rowspan: "rowSpan", contenteditable: "contentEditable", spellcheck: "spellCheck", for: "htmlFor" };

function domProps(attrs: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined) continue;
    if (k === "style") out.style = cssToObject(String(v));
    else out[RENAME[k] ?? k] = String(v);
  }
  return out;
}

/** Turns a ProseMirror DOMOutputSpec array into React, with `hole` filling the `0` slot. */
export function specToReact(spec: DOMOutputSpec, hole: ReactNode, key?: string | number): ReactNode {
  if (typeof spec === "string") return spec;
  if (!Array.isArray(spec)) return null;
  const [tag, maybeAttrs, ...rest] = spec as unknown[];
  const hasAttrs = maybeAttrs !== null && typeof maybeAttrs === "object" && !Array.isArray(maybeAttrs);
  const props = hasAttrs ? domProps(maybeAttrs as Record<string, unknown>) : {};
  const kids = hasAttrs ? rest : [maybeAttrs, ...rest].filter((x) => x !== undefined);
  const parts: ReactNode[] = [];
  kids.forEach((k, i) => {
    if (k === 0) parts.push(hole);
    else parts.push(specToReact(k as DOMOutputSpec, hole, i));
  });
  const name = String(tag);
  if (VOID.has(name)) return createElement(name, { ...props, key });
  return createElement(name, { ...props, key }, ...parts);
}

function sameMark(a: JMark, b: JMark): boolean {
  return a.type === b.type && JSON.stringify(a.attrs ?? {}) === JSON.stringify(b.attrs ?? {});
}

/** A link whose href fails the scheme rule renders no anchor at all: its text only (the server does the same). */
function markElement(m: JMark, kids: ReactNode[], key: Key, extra?: RenderOpts["marks"]): ReactNode {
  const spec = markDom(m.type) ?? (extra && Object.hasOwn(extra, m.type) ? extra[m.type] : undefined);
  const attrs = markAttrs(m.type, m.attrs);
  if (!spec || (m.type === "link" && !linkAllowed(attrs.href))) return createElement(Fragment, { key }, kids);
  return specToReact(spec(attrs), createElement(Fragment, null, kids), key);
}

/** ProseMirror's browser checks (prosemirror-view), so static paint adds the same textblock hack nodes. */
const nav = typeof navigator === "undefined" ? null : navigator;
const UA = nav?.userAgent ?? "";
const IE = /MSIE \d|Trident\/(?:[7-9]|\d{2,})\..*rv:(\d+)|Edge\/(\d+)/.test(UA);
const SEPARATOR_BROWSER = !!/Chrome\/(\d+)/.exec(UA) || (!IE && !!nav && /Apple Computer/.test(nav.vendor));
const GECKO = !IE && /gecko\/(\d+)/i.test(UA);

const isViewAtom = (n: JNode) => n.type !== "text" && n.type !== "hardBreak" && !!viewOf(n.type)?.inline;
const isInlineAtom = (n: JNode) => n.type !== "text";

/** PM adds a trailing <br> to a textblock that is empty or ends in a non-text node or a newline. */
function needsTrailingBreak(content: JNode[]): boolean {
  const last = content[content.length - 1];
  if (!last || last.type !== "text") return true;
  const text = textOfNode(last);
  return text.endsWith("\n") || (GECKO && /\s$/.test(text));
}

type Key = string | number;

const separator = (key: string) => createElement("img", { key, className: "ProseMirror-separator", alt: "" });

/** The node's own React key (given by its sibling list), the render options and the comment highlights. */
export interface RenderCtx {
  key: Key;
  opts: RenderOpts;
  hl?: HlIndex;
  /** Inside a textblock's inline content. */
  inline?: boolean;
  /** Nodes above this one (top-level blocks are 0). */
  depth?: number;
  /** In a top-level block past the page bound (pagePlan): its tables paint collapsed unless shown. */
  hidden?: boolean;
}

/** Shown for a node this schema does not know: never its attributes or content (they may be anything). */
export const UNKNOWN_TEXT = "Content this version cannot show";
/** Real documents nest a few dozen levels; past this a node shows TOO_DEEP_TEXT instead of overflowing the stack. */
export const MAX_DEPTH = 200;
export const TOO_DEEP_TEXT = "Content nested too deeply to show";
const unknownNode = (ctx: RenderCtx, text = UNKNOWN_TEXT) => createElement(ctx.inline ? "span" : "div", { key: ctx.key, className: "os-unknown" }, text);
const textOfNode = (n: JNode): string => (typeof n.text === "string" ? n.text : "");

/** A comment highlight in one textblock, in text positions (each character and each inline node counts 1). */
export interface HlRange {
  from: number;
  to: number;
  thread: string;
  cls: string;
}
/** Highlights by textblock blockId. */
export type HlIndex = Map<string, HlRange[]>;

/** Highlights covering [a, b): one class string (ProseMirror merges overlapping inline decorations onto one
 * element) and the shortest thread, which a click opens (as the editor's threadAt). */
function cover(ranges: HlRange[] | undefined, a: number, b: number): { className: string; "data-thread": string } | null {
  const over = ranges?.filter((r) => r.from <= a && r.to >= b).toSorted((x, y) => x.to - x.from - (y.to - y.from));
  return over?.length ? { className: over.map((r) => r.cls).join(" "), "data-thread": over[0]!.thread } : null;
}

/** `text` (starting at position `at`) split where highlights start and end. */
function hlText(text: string, at: number, ranges: HlRange[] | undefined, next: () => string): ReactNode[] {
  const end = at + text.length;
  const edges = ranges?.flatMap((r) => [r.from, r.to]).filter((p) => p > at && p < end);
  if (!ranges?.some((r) => r.from < end && r.to > at)) return [text];
  const cuts = [...new Set([at, end, ...edges!])].toSorted((a, b) => a - b);
  return cuts.slice(1).map((b, i) => {
    const part = text.slice(cuts[i]! - at, b - at);
    const c = cover(ranges, cuts[i]!, b);
    return c ? createElement("span", { key: next(), ...c }, part) : part;
  });
}

/** Keys for sibling blocks: the blockId (stable across inserts above and edits inside), else the position. */
function blockKeys(nodes: JNode[]): Key[] {
  const seen = new Set<string>();
  return nodes.map((n, i) => {
    const id = n?.attrs?.blockId;
    if (typeof id !== "string" || seen.has(id)) return `i:${i}`;
    seen.add(id);
    return `b:${id}`;
  });
}

/** An inline node under a highlight takes its class on its own element, as decorations patch a node's DOM. */
function hlAtom(el: ReactNode, c: ReturnType<typeof cover>): ReactNode {
  if (!c || !isValidElement<{ className?: string }>(el)) return el;
  return cloneElement(el, { className: `${el.props.className ?? ""} ${c.className}`.trim(), "data-thread": c["data-thread"] } as Record<string, string>);
}

function inlineContent(nodes: JNode[], opts: RenderOpts, ranges: HlRange[] | undefined, depth: number): ReactNode[] {
  const root: ReactNode[] = [];
  const stack: { mark: JMark; kids: ReactNode[] }[] = [];
  let k = 0;
  const next = () => `k${k++}`;
  const top = () => (stack.length ? stack[stack.length - 1]!.kids : root);
  const close = () => {
    const f = stack.pop()!;
    top().push(markElement(f.mark, f.kids, next(), opts.marks));
  };
  /** Closes the open marks `marks` does not continue, then opens its new ones. */
  const openMarks = (marks: JMark[]) => {
    let keep = 0;
    while (keep < stack.length && keep < marks.length && sameMark(stack[keep]!.mark, marks[keep]!)) keep += 1;
    while (stack.length > keep) close();
    for (let j = keep; j < marks.length; j += 1) stack.push({ mark: marks[j]!, kids: [] });
  };
  /** Renders `n` at text position `pos`; the positions it takes (one per character, one for an inline node). */
  const add = (n: JNode, pos: number): number => {
    if (n.type !== "text") {
      top().push(hlAtom(renderNode(n, { key: next(), opts, inline: true, depth }), cover(ranges, pos, pos + 1)));
      return 1;
    }
    const text = textOfNode(n);
    top().push(...hlText(text, pos, ranges, next));
    return text.length;
  };
  const finish = () => {
    const last = nodes[nodes.length - 1];
    const trailing = needsTrailingBreak(nodes);
    if (trailing && SEPARATOR_BROWSER && last && isViewAtom(last)) top().push(separator(next()));
    while (stack.length) close();
    if (trailing) root.push(createElement("br", { key: next(), className: "ProseMirror-trailingBreak" }));
  };
  let atBufferPos = true;
  let pos = 0;
  for (const n of nodes) {
    openMarks(n.marks ?? []);
    if (atBufferPos && isInlineAtom(n)) top().push(separator(next()));
    pos += add(n, pos);
    atBufferPos = isInlineAtom(n);
  }
  finish();
  return root;
}

/** Child lists go to React as one array (keyed), never spread into arguments: a huge list cannot hit the call limit. */
function children(n: JNode, ctx: RenderCtx): ReactNode {
  const content = n.content ?? [];
  const id = n.attrs?.blockId;
  const depth = (ctx.depth ?? 0) + 1;
  if (TEXTBLOCKS.has(n.type)) return createElement(Fragment, null, inlineContent(content, ctx.opts, typeof id === "string" ? ctx.hl?.get(id) : undefined, depth));
  const keys = blockKeys(content);
  return createElement(Fragment, null, content.map((c, i) => renderNode(c, { key: keys[i]!, opts: ctx.opts, hl: ctx.hl, depth, hidden: ctx.hidden })));
}

const textOf = (n: JNode): string => (n.content ?? []).map(textOfNode).join("");

function renderView(n: JNode, ctx: RenderCtx): ReactNode {
  const entry = viewOf(n.type)!;
  const extra = n.type === "include" ? { renderDoc: ctx.opts.includeDoc } : {};
  const tag = entry.outer ?? (entry.inline ? "span" : "div");
  const view = createElement(entry.View, { attrs: nodeAttrs(n.type, n.attrs), selected: false, text: entry.text ? textOf(n) : undefined, ...extra }, children(n, ctx));
  return createElement(tag, { key: ctx.key, className: `react-renderer node-${n.type} os-node` }, view);
}

function cellWidth(c: JNode | null | undefined): CellWidth {
  const a = nodeAttrs(c?.type ?? "", c?.attrs);
  return { colspan: (a.colspan as number) ?? 1, colwidth: (a.colwidth as number[] | null) ?? null };
}

const rowsOf = (n: JNode): JNode[] => (Array.isArray(n?.content) ? n.content : []);
const spansOf = (row: JNode) => rowSpans(rowsOf(row).length, (c) => rowsOf(row)[c]?.attrs);
const fitTable = (n: JNode) => fitRows(rowsOf(n).length, (i) => spansOf(rowsOf(n)[i]!));
const wrapperProps = (n: JNode) => domProps(tableWrapperAttrs(nodeAttrs("table", n.attrs)));

/** The line under a table painted in part, or in place of a collapsed one (live: impl/bigTable.ts, same DOM). */
const note = (text: string | null, label: string, onClick: (e: MouseEvent<HTMLElement>) => void) =>
  createElement(
    "div",
    { className: "os-include-notice os-tbl-more" },
    text && createElement("span", null, text),
    createElement("button", { type: "button", className: "os-include-link", onClick }, label),
    text && createElement("span", { className: "os-tbl-status", role: "status" }),
  );

/** The CSV code is its own chunk, loaded on click with the table passed in (it imports nothing static). Safari may
 * refuse a clipboard write after the load: the copy then offers the same text as a download. */
const copyCsv = (n: JNode) => (e: MouseEvent<HTMLElement>) => {
  const box = e.currentTarget.parentElement!;
  void import("../tableCsv").then((m) => m.copyTable(box, m.jsonGrid(n, TEXTBLOCKS)));
};

function renderTable(n: JNode, ctx: RenderCtx): ReactNode {
  if (ctx.hidden && !shown(n)) return createElement(Collapsed, { key: ctx.key, n, ctx: { ...ctx, hidden: false } });
  const rows = rowsOf(n);
  const fit = fitTable(n);
  const frame = tableFrame(rowsOf(rows[0]!).slice(0, MAX_COLUMNS).map(cellWidth));
  const style: Record<string, string> = {};
  if (frame.width) style.width = frame.width;
  if (frame.minWidth) style.minWidth = frame.minWidth;
  const cols = frame.cols.map((w, i) => createElement("col", { key: i, style: cssToObject(colStyle(w)) }));
  const body = fit.over ? { ...n, content: rows.slice(0, fit.rows) } : n;
  const more = fit.over && note(moreRowsText(rows.length - fit.rows), COPY_CSV_TEXT, copyCsv(n));
  return createElement(
    "div",
    { key: ctx.key, ...wrapperProps(n) },
    createElement("table", { style }, createElement("colgroup", null, cols), createElement("tbody", null, children(body, ctx))),
    more,
  );
}

/** A table past the page bound: its wrapper and "Show table (N rows)", which paints it in place. */
function Collapsed({ n, ctx }: { n: JNode; ctx: RenderCtx }): ReactNode {
  const [open, setOpen] = useState(false);
  if (open) return renderTable(n, ctx);
  const id = n.attrs?.blockId;
  const show = () => {
    if (typeof id === "string") shownTables.add(id);
    setOpen(true);
  };
  return createElement("div", wrapperProps(n), note(null, showTableText(rowsOf(n).length), show));
}

/** Cells a block paints in tables, nested ones too (a cell's own tables are past its table's count). */
function painted(n: JNode, depth = 0): Painted {
  if (n?.type === "table") return [fitTable(n).cells, fitTable(n).rows];
  const s: Painted = [0, 0];
  if (depth >= MAX_DEPTH || TEXTBLOCKS.has(n?.type)) return s;
  for (const c of rowsOf(n)) {
    const [a, b] = painted(c, depth + 1);
    s[0] += a;
    s[1] += b;
  }
  return s;
}
const shown = (n: JNode) => shownTables.has(n.attrs?.blockId as string);

function renderTaskItem(n: JNode, ctx: RenderCtx): ReactNode {
  const a = nodeAttrs("taskItem", n.attrs);
  const checked = a.checked === true;
  const label = taskItemLabel(checked);
  return createElement(
    "li",
    { key: ctx.key, "data-type": "taskItem", "data-checked": String(checked), ...(a.blockId ? { "data-block-id": a.blockId as string } : {}) },
    createElement("label", { contentEditable: "false", suppressContentEditableWarning: true }, createElement("input", { type: "checkbox", defaultChecked: checked, "aria-label": label })),
    createElement("div", null, children(n, ctx)),
  );
}

export function renderNode(n: JNode, ctx: RenderCtx): ReactNode {
  const out = renderPlain(n, ctx);
  return typeof n?.diff === "string" && isValidElement(out) ? cloneElement(out as ReactElement<Record<string, unknown>>, { "data-diff": n.diff }) : out;
}

/** Past MAX_DEPTH here, or past MAX_Y_DEPTH when read from Yjs (schema/yjson.ts left a TOO_DEEP stand-in). */
const tooDeep = (n: JNode, ctx: RenderCtx) => (ctx.depth ?? 0) > MAX_DEPTH || n.type === TOO_DEEP;

/** Every attr a renderer reads went through nodeAttrs/markAttrs: a peer's raw Yjs value is valid or the default. */
function renderPlain(n: JNode, ctx: RenderCtx): ReactNode {
  if (!n || typeof n.type !== "string") return null;
  if (n.type === "text") return textOfNode(n);
  if (tooDeep(n, ctx)) return unknownNode(ctx, TOO_DEEP_TEXT);
  if (n.type === "table") return renderTable(n, ctx);
  if (n.type === "taskItem") return renderTaskItem(n, ctx);
  if (viewOf(n.type)) return renderView(n, ctx);
  const spec = nodeDom(n.type);
  if (!spec) return unknownNode(ctx);
  return specToReact(spec(nodeAttrs(n.type, n.attrs)), children(n, ctx), ctx.key);
}

export interface RenderOpts {
  includeDoc?: (doc: unknown, blockId: string | null) => ReactNode;
  /** Render-only marks (version diff insertions/deletions). */
  marks?: Record<string, (attrs: Record<string, unknown>) => DOMOutputSpec>;
}

const NO_OPTS: RenderOpts = {};
type Entry = { key: Key; sig: string; el: ReactNode };
const CACHE = new WeakMap<RenderOpts, WeakMap<JNode, Entry>>();

/** The highlights inside one top-level block, as a string (changes exactly when they do). */
function hlSig(n: JNode, hl: HlIndex | undefined): string {
  if (!hl?.size) return "";
  let s = "";
  const walk = (x: JNode, depth: number) => {
    const id = x?.attrs?.blockId;
    const r = typeof id === "string" ? hl.get(id) : undefined;
    if (r) s += id + JSON.stringify(r);
    if (depth < MAX_DEPTH && !TEXTBLOCKS.has(x?.type)) x?.content?.forEach((c) => walk(c, depth + 1));
  };
  walk(n, 0);
  return s;
}

/** The same top-level node object (and options object, and highlights) returns the identical element, so React
 * skips it: a reader of a live doc re-renders only the blocks whose JSON or highlights changed, and no block
 * remounts on an insert above. */
export function renderBlocks(doc: JNode, opts: RenderOpts = NO_OPTS, hl?: HlIndex): ReactNode {
  let cache = CACHE.get(opts);
  if (!cache) CACHE.set(opts, (cache = new WeakMap()));
  const content = doc.content ?? [];
  const keys = blockKeys(content);
  const plan = pagePlan(content, painted, shown);
  return createElement(Fragment, null, content.map((c, i) => (plan.has(c) ? renderNode(c, { key: keys[i]!, opts, hl, hidden: true }) : cached(cache!, c, { key: keys[i]!, opts, hl }))));
}

function cached(cache: WeakMap<JNode, Entry>, n: JNode, ctx: RenderCtx): ReactNode {
  if (!n || typeof n !== "object") return null;
  const sig = hlSig(n, ctx.hl);
  const hit = cache.get(n);
  if (hit && hit.key === ctx.key && hit.sig === sig) return hit.el;
  const el = renderNode(n, ctx);
  cache.set(n, { key: ctx.key, sig, el });
  return el;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
