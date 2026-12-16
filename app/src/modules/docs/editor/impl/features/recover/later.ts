// Causal order inside one block's text: Yjs items name the neighbours they were typed between (origin, rightOrigin),
// and an item can only name one its author already had. So naming a character proves being typed after it.
import * as Y from "yjs";
import type { Proof } from "./align";

/** A textblock's live text items with their offsets, in blockText offsets (inline atoms count as their size). */
export type TextIndex = { off: number; item: Y.Item }[];

type Range = { client: number; a: number; b: number };

/** Most items walked between a character and its left context: past that, nothing is proven. */
const MAX_UNITS = 64;

function textItems(t: Y.XmlText, off: number, out: TextIndex): number {
  let at = off;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let it = t._start; it; it = it.right) {
    if (it.deleted || !it.countable) continue;
    out.push({ off: at, item: it });
    at += it.length;
  }
  return at;
}

export function textIndex(el: Y.XmlElement, size: (t: Y.AbstractType<unknown>) => number): TextIndex {
  const out: TextIndex = [];
  let off = 0;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let it = el._start; it; it = it.right) {
    if (it.deleted || !(it.content instanceof Y.ContentType)) continue;
    const child = it.content.type as Y.AbstractType<unknown>;
    off = child instanceof Y.XmlText ? textItems(child, off, out) : off + size(child);
  }
  return out;
}

/** The item holding the character at `off`, and that character's clock. */
function itemAt(index: TextIndex, off: number): { item: Y.Item; clock: number } | null {
  let lo = 0;
  let hi = index.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const e = index[mid];
    if (off < e!.off) hi = mid - 1;
    else if (off >= e!.off + e!.item.length) lo = mid + 1;
    else return { item: e!.item, clock: e!.item.id.clock + off - e!.off };
  }
  return null;
}

const named = (id: Y.ID | null, known: readonly Range[]): boolean => !!id && known.some((r) => r.client === id.client && id.clock >= r.a && id.clock < r.b);
const rangeOf = (it: Y.Item): Range => ({ client: it.id.client, a: it.id.clock, b: it.id.clock + it.length });
const visible = (it: Y.Item): boolean => !it.deleted && it.countable;

/** The items beside `m` up to `n` visible characters (tombstones and formats too: they link the chain). */
function unitsBeside(m: Y.Item, n: number, left: boolean): Y.Item[] | null {
  const out: Y.Item[] = [];
  let need = n;
  for (let it = left ? m.left : m.right; it && need > 0 && out.length < MAX_UNITS; it = left ? it.left : it.right) {
    out.push(it);
    if (visible(it)) need -= it.length;
  }
  return need > 0 ? null : out;
}

/** A split item's right part names its left part as origin: that was typed with it, not after. */
const leftOf = (u: Y.Item): Y.ID | null => (u.origin && u.origin.client === u.id.client && u.origin.clock === u.id.clock - 1 ? null : u.origin);

/** Grows `known` with every unit that names a known character, until nothing changes. */
function spread(units: readonly Y.Item[], known: Range[]): Set<Y.Item> {
  const later = new Set<Y.Item>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const u of units) {
      if (later.has(u) || !(named(u.rightOrigin, known) || named(leftOf(u), known))) continue;
      later.add(u);
      known.push(rangeOf(u));
      grew = true;
    }
  }
  return later;
}

/** At the edge of its item on the gap's side: else its item-mates in the gap were typed with it, not after. */
function atEdge(m: { item: Y.Item; clock: number }, left: boolean): boolean {
  return m.clock === (left ? m.item.id.clock : m.item.id.clock + m.item.length - 1);
}

/** Whether every character in [a, b), right before or right after the one at `at`, was typed after it existed: each
 * names it, or names one that does. Then, before they were typed, nothing stood between it and the gap's far side. */
function typedAfter(index: TextIndex, at: number, a: number, b: number): boolean {
  const m = itemAt(index, at);
  const left = b === at;
  if (!m || b <= a || (!left && a !== at + 1) || !atEdge(m, left)) return false;
  const units = unitsBeside(m.item, b - a, left);
  if (!units) return false;
  const later = spread(units, [{ client: m.item.id.client, a: m.clock, b: m.clock + 1 }]);
  return units.every((u) => later.has(u) || !visible(u));
}

/** The proofs align.ts uses, for the block indexed by `index`. */
export const proofOf = (index: TextIndex): Proof => ({
  after: (at, a, b) => typedAfter(index, at, a, b),
  author: (at) => itemAt(index, at)?.item.id.client ?? null,
});
