// Column layouts: width math (percent of the row, null = equal share) and the transforms the bar and handles use.
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Transaction } from "@tiptap/pm/state";

/** Narrowest a column may be dragged to (percent). */
export const MIN_COLUMN = 15;

export const round1 = (x: number): number => Math.round(x * 10) / 10;

/** Widths that sum to 100, with nulls and junk sharing what the stored widths leave. */
export function normalizeWidths(ws: readonly (number | null | undefined)[]): number[] {
  const known = ws.map((w) => (typeof w === "number" && Number.isFinite(w) && w > 0 ? w : null));
  const fixed = known.reduce<number>((s, w) => s + (w ?? 0), 0);
  const free = known.filter((w) => w === null).length;
  const share = free ? Math.max(0, 100 - fixed) / free : 0;
  const raw = known.map((w) => w ?? (share || 100 / ws.length));
  const total = raw.reduce((s, w) => s + w, 0) || 1;
  return raw.map((w) => (w / total) * 100);
}

/** Moves the boundary after column `i` to `at` percent of the row (cumulative), keeping both sides ≥ min. */
export function dragBoundary(widths: readonly number[], i: number, at: number, min = MIN_COLUMN): number[] {
  const ws = normalizeWidths(widths);
  if (i < 0 || i >= ws.length - 1) return ws;
  const before = ws.slice(0, i).reduce((s, w) => s + w, 0);
  const pair = ws[i]! + ws[i + 1]!;
  const left = Math.min(Math.max(at - before, min), pair - min);
  const out = [...ws];
  out[i] = round1(left);
  out[i + 1] = round1(pair - left);
  return out;
}

/** Widths stored for a column node list (null when every column is the same size). */
export function storedWidths(ws: readonly number[]): (number | null)[] {
  const n = ws.length;
  return ws.every((w) => Math.abs(w - 100 / n) < 0.6) ? ws.map(() => null) : ws.map(round1);
}

export interface Preset {
  id: string;
  label: string;
  ratio: number[];
}

export const PRESETS: Record<2 | 3, Preset[]> = {
  2: [
    { id: "equal", label: "Equal widths", ratio: [1, 1] },
    { id: "1:2", label: "Narrow left", ratio: [1, 2] },
    { id: "2:1", label: "Narrow right", ratio: [2, 1] },
  ],
  3: [
    { id: "equal", label: "Equal widths", ratio: [1, 1, 1] },
    { id: "1:2:1", label: "Wide middle", ratio: [1, 2, 1] },
  ],
};

export function presetWidths(ratio: readonly number[]): number[] {
  const total = ratio.reduce((s, r) => s + r, 0);
  return ratio.map((r) => (r / total) * 100);
}

/** The preset the current widths match, if any. */
export function activePreset(n: 2 | 3, widths: readonly number[]): string | null {
  const ws = normalizeWidths(widths);
  const hit = PRESETS[n].find((p) => presetWidths(p.ratio).every((w, i) => Math.abs(w - ws[i]!) < 1));
  return hit?.id ?? null;
}

export const columnWidthsOf = (columns: PMNode): number[] => {
  const ws: (number | null)[] = [];
  columns.forEach((c) => void ws.push(c.attrs.width as number | null));
  return normalizeWidths(ws);
};

/** Sets each column's width (null = equal share). */
export function setWidths(tr: Transaction, pos: number, columns: PMNode, widths: readonly (number | null)[]): Transaction {
  let at = pos + 1;
  columns.forEach((col, _o, i) => {
    const width = widths[i] ?? null;
    if (col.attrs.width !== width) tr.setNodeMarkup(tr.mapping.map(at), undefined, { ...col.attrs, width });
    at += col.nodeSize;
  });
  return tr;
}

const isBlank = (col: PMNode) => col.childCount === 1 && col.firstChild!.isTextblock && !col.firstChild!.content.size;

/** 2 ↔ 3 columns (widths reset to equal). A removed column's blocks move into the column before it. */
export function setCount(tr: Transaction, pos: number, columns: PMNode, n: 2 | 3): Transaction {
  const { schema } = tr.doc.type;
  const end = pos + columns.nodeSize - 1;
  if (n > columns.childCount) tr.insert(end, schema.nodes.column!.create({ width: null }, schema.nodes.paragraph!.create()));
  if (n < columns.childCount) {
    const last = columns.lastChild!;
    const lastPos = end - last.nodeSize;
    tr.delete(lastPos, lastPos + last.nodeSize);
    if (!isBlank(last)) tr.insert(lastPos - 1, last.content);
  }
  const now = tr.doc.nodeAt(pos);
  return now ? setWidths(tr, pos, now, []) : tr;
}

/** Where `at` (inside a column's content) lands once the columns are unwrapped; null when outside. */
export function unwrappedPos(pos: number, columns: PMNode, at: number): number | null {
  let inner = pos + 2;
  let flat = pos;
  for (let i = 0; i < columns.childCount; i += 1) {
    const col = columns.child(i);
    if (at >= inner && at <= inner + col.content.size) return flat + (at - inner);
    flat += col.content.size;
    inner += col.nodeSize;
  }
  return null;
}

/** Removes the layout: the columns' blocks follow each other in reading order (the caret stays put). */
export function unwrapColumns(tr: Transaction, pos: number, columns: PMNode): Transaction {
  const blocks: PMNode[] = [];
  columns.forEach((col) => col.forEach((b) => void blocks.push(b)));
  const caret = unwrappedPos(pos, columns, tr.selection.from);
  tr.replaceWith(pos, pos + columns.nodeSize, blocks);
  if (caret !== null) tr.setSelection(TextSelection.near(tr.doc.resolve(caret)));
  return tr;
}
