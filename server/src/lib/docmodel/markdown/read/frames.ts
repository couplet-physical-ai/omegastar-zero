// Finishing blocks and containers: textblocks, code, directive fences, block-id comments and the frame stack.
//
// Port note: Rust adds these as `impl Builder` methods; here they are functions of the builder (`mod.ts` calls them).
import type { Alignment, CodeBlockKind, Range } from "../../cmark/mod.ts";
import { Node } from "../../model.ts";
import { isMdMarker } from "../../render/marker.ts";
import { trimEnd } from "../../rs.ts";
import { MAX_DEPTH } from "../../limits.ts";
import type { Carrier, Dir } from "../syntax.ts";
import * as blocks from "./blocks.ts";
import { CellKind, Nbsp } from "./blocks.ts";
import { TextBuf } from "./inline.ts";
import * as budget from "./budget.ts";
import { type Builder, Frame, type FrameKind, Nesting } from "./mod.ts";
import * as nodes from "./nodes.ts";

/** Whether blocks' content was already counted against the node budget. */
type Budgeted = "Counted" | "Uncounted";
function budgeted(b: boolean): Budgeted {
  return b ? "Counted" : "Uncounted";
}

export function closeText(b: Builder): void {
  const inl = b.inline;
  if (inl === undefined) return;
  b.inline = undefined;
  b.implicit = false;
  const kind = inl.kind;
  const fresh = inl.fresh;
  const [ns, lead] = inl.finish();
  let out: Node[];
  if (kind.kind === "Para") out = blocks.paraBlocks(ns, Nbsp.from(b.nbsp));
  else if (kind.kind === "Heading") out = [blocks.heading(kind.level, ns)];
  else out = [cell(b, ns)];
  put(b, out, lead, budgeted(fresh));
}

function cell(b: Builder, ns: Node[]): Node {
  const n = b.frames.length;
  const top = b.frames[n - 1];
  let head = false;
  let col = 0;
  if (top !== undefined && top.kind.kind === "Row") {
    head = top.kind.head;
    col = top.blocks.length;
  }
  let align: Alignment = "None";
  const table = n >= 2 ? b.frames[n - 2] : undefined;
  if (table !== undefined && table.kind.kind === "Table") align = table.kind.aligns[col] ?? "None";
  return blocks.cell(CellKind.from(head), align, ns);
}

export function openCode(b: Builder, kind: CodeBlockKind): void {
  closeImplicit(b);
  const info = kind.kind === "Fenced" ? b.pre.restore(kind.info) : undefined;
  b.code = [info, new TextBuf()];
}

export function closeCode(b: Builder): void {
  const code = b.code;
  if (code === undefined) return;
  b.code = undefined;
  const [info, text] = code;
  const node = blocks.code(info, b.pre.restore(text.join()));
  addLeaf(b, node);
}

export function closeHtml(b: Builder): void {
  const parts = b.html;
  if (parts === undefined) return;
  b.html = undefined;
  const html = parts.join();
  if (isMdMarker(html)) return;
  const pre = b.pre;
  const it = pre.blockItem(html);
  switch (it?.kind.kind) {
    case "Open":
      // the sentinel table's values are only read from here on, so they are shared instead of cloned
      if (it.kind.kind === "Open") push(b, { kind: "Dir", dir: it.kind.dir });
      return;
    case "Close":
      closeFence(b, it.source);
      return;
    case "Leaf":
      if (it.kind.kind === "Leaf") leaf(b, it.kind.dir, it.source);
      return;
    case "Carrier":
      if (it.kind.kind === "Carrier") carrier(b, it.kind.carrier);
      return;
    default:
      addLeaf(b, blocks.literal(pre.restore(html), b.budget.room()));
  }
}

function topKind(b: Builder): FrameKind | undefined {
  return b.frames[b.frames.length - 1]?.kind;
}

function closeFence(b: Builder, src: string): void {
  closeImplicit(b);
  if (topKind(b)?.kind === "Dir") pop(b);
  else addLeaf(b, blocks.literal(src, b.budget.room()));
}

function leaf(b: Builder, d: Dir, src: string): void {
  const text = nodes.refusedLeaf(d, b.budget);
  if (text !== undefined) {
    addLeaf(b, text);
    return;
  }
  const top = topKind(b);
  const inTable = top?.kind === "Dir" && top.dir.kind === "table";
  const node = d.kind === "tableRow" && !inTable ? undefined : nodes.directive(d, []);
  addLeaf(b, node ?? blocks.literal(src, b.budget.room()));
}

function carrier(b: Builder, c: Carrier): void {
  closeImplicit(b);
  if (b.frames[b.frames.length - 1]?.pending !== undefined) add(b, [nodes.paragraph([])], undefined);
  const top = b.frames[b.frames.length - 1];
  if (top !== undefined) top.pending = c;
}

export function addLeaf(b: Builder, node: Node): void {
  closeImplicit(b);
  b.budget.spend(node.content.length);
  add(b, [node], undefined);
}

function add(b: Builder, bs: Node[], own: Carrier | undefined): void {
  put(b, bs, own, "Uncounted");
}

/**
 * Appends finished blocks to the top frame. Block-id comments go on the first one.
 * When the node budget is exceeded, block text goes to the overflow paragraph unless already counted (`counted`).
 */
function put(b: Builder, bs: Node[], own: Carrier | undefined, counted: Budgeted): void {
  if (b.budget.over() && counted === "Uncounted") {
    b.spans = undefined;
    for (const x of bs) budget.spill(x, b.overflow);
    return;
  }
  b.budget.spend(bs.length);
  if (b.frames.length === 1) span(b, bs.length);
  const top = b.frames[b.frames.length - 1];
  if (top === undefined) return;
  const first = bs[0];
  if (first !== undefined) comments(top, first, own);
  for (const x of bs) top.blocks.push(x);
}

/** Pushes a container; it is flattened when its leaves would pass `MAX_DEPTH` (decision lists never nest). */
export function push(b: Builder, kind: FrameKind): void {
  closeImplicit(b);
  const f = b.frames[b.frames.length - 1];
  const depth = f?.depth ?? 1;
  const parentFlat = f?.flat ?? false;
  const decisions = f !== undefined && f.kind.kind === "Dir" && f.kind.dir.kind === "decisionList";
  const [inc, below, child] = shape(kind);
  const flat = (child && parentFlat) || (!decisions && depth + inc + below > MAX_DEPTH);
  const d = flat || decisions ? depth : depth + inc;
  b.frames.push(new Frame(kind, d, Nesting.from(flat)));
}

export function popContainer(b: Builder): void {
  closeImplicit(b);
  while (topKind(b)?.kind === "Dir") pop(b);
  pop(b);
}

function pop(b: Builder): void {
  if (b.frames.length < 2) return;
  const f = b.frames.pop();
  if (f === undefined) return;
  const c = f.pending;
  if (c !== undefined) {
    f.pending = undefined;
    const p = nodes.paragraph([]);
    nodes.apply(p, c);
    f.blocks.push(p);
  }
  const counted = f.blocks.length > 0;
  const built = f.flat ? f.blocks : build(f);
  let empty = 0;
  for (const x of built) if (x.content.length === 0) empty++;
  b.budget.spend(empty * 2);
  put(b, built, undefined, budgeted(counted));
}

/** Records the source range of `n` blocks just added at the top level. */
function span(b: Builder, n: number): void {
  const start = b.rootFrom;
  const end = Math.max(b.at, b.rootFrom);
  b.rootFrom = end;
  if (b.spans !== undefined) {
    for (let i = 0; i < n; i++) b.spans.push({ start, end });
  }
}

export function finish(b: Builder): [Node, Range[] | undefined] {
  closeText(b);
  while (b.frames.length > 1) pop(b);
  const f = b.frames.pop();
  const root: Node[] = f?.blocks ?? [];
  const pending = f?.pending;
  if (pending !== undefined) {
    const p = nodes.paragraph([]);
    nodes.apply(p, pending);
    root.push(p);
    b.at = b.pre.textLen();
    span(b, 1);
  }
  const rest = trimEnd(b.overflow.toString());
  if (rest !== "") {
    root.push(nodes.paragraph([Node.text(rest, [])]));
    b.spans = undefined;
  }
  return [Node.element("doc", {}, root), b.spans];
}

export function closeImplicit(b: Builder): void {
  if (b.implicit && b.inline !== undefined) closeText(b);
  b.implicit = false;
}

/** The frame's waiting block-id comment, then the block's own (a list item's first paragraph: after the item id). */
function comments(top: Frame, first: Node, own: Carrier | undefined): void {
  const lead = top.kind.kind === "Item" && top.blocks.length === 0;
  const c = top.pending;
  if (c !== undefined) {
    top.pending = undefined;
    nodes.apply(first, c);
  }
  if (own === undefined) return;
  if (lead && first.type === "paragraph") {
    top.lead = own.ids[0];
    nodes.apply(first, nodes.rest(own));
  } else {
    nodes.apply(first, own);
  }
}

/** A frame's added node depth, the levels its leaves need below it, and whether it follows its parent's flattening. */
function shape(kind: FrameKind): [number, number, boolean] {
  switch (kind.kind) {
    case "Table":
      return [2, 3, false];
    case "Dir":
      if (kind.dir.kind === "table" || kind.dir.kind === "columns") {
        return [kind.dir.kind === "table" ? 2 : 1, 3, false];
      }
      return [1, 2, false];
    case "List":
      return [1, 3, false];
    case "Row":
      return [0, 3, true];
    case "Item":
      return [1, 2, true];
    default:
      return [1, 2, false];
  }
}

function build(f: Frame): Node[] {
  const k = f.kind;
  switch (k.kind) {
    case "Root":
      return f.blocks;
    case "Quote":
      return [blocks.quote(k.quoteKind, f.blocks)];
    case "List":
      return nodes.lists(k.start, f.blocks);
    case "Item":
      return [nodes.item(f.blocks, f.task, f.lead)];
    case "Dir": {
      const content =
        k.dir.kind === "decisionList"
          ? nodes.decisions(f.blocks)
          : k.dir.kind === "table"
            ? nodes.tableRows(f.blocks)
            : f.blocks;
      const n = nodes.directive(k.dir, content);
      return n === undefined ? [] : [n];
    }
    case "Table":
      return [Node.element("table", {}, f.blocks)];
    case "Row":
      return [Node.element("tableRow", {}, f.blocks)];
  }
}
