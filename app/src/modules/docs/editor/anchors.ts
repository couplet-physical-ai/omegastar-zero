// Where an inline comment anchor's text is now, with Yjs alone (the editor and DocStatic highlights both use it).
// Positions count each character and each inline node as 1. Order: positions, then blockId + quote, then unique quote.
import * as Y from "yjs";
import { TEXTBLOCKS } from "./textblocks";
import type { InlineAnchor } from "./types";
import { MAX_Y_DEPTH } from "../schema/yjson";

/** A textblock and a range in its text. */
export type Span = [el: Y.XmlElement, from: number, to: number];

/** The server's caps on `quote` (API.md §8): UTF-16 units, and bytes as JSON-escaped UTF-8. */
export const QUOTE_CHARS = 2000;
export const QUOTE_BYTES = 6144;

const width = (c: number) => (c === 0x22 || c === 0x5c ? 2 : c < 0x20 ? 6 : c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4);

/** Length of the longest prefix of whole code points within `chars` units and `bytes` bytes. */
function prefixWithin(s: string, chars: number, bytes: number): number {
  let i = 0;
  let used = 0;
  while (i < s.length) {
    const c = s.codePointAt(i) as number;
    const n = c > 0xffff ? 2 : 1;
    used += width(c);
    if (i + n > chars || used > bytes) break;
    i += n;
  }
  return i;
}

/** The quote as the server takes it, so a new anchor always fits its caps (8 KiB in all). */
export const clipQuote = (s: string) => s.slice(0, prefixWithin(s, QUOTE_CHARS, QUOTE_BYTES));

/** A quote this close to the caps may have lost its end: it is then matched as a prefix. */
const nearCap = (q: string) => prefixWithin(q, QUOTE_CHARS - 2, QUOTE_BYTES - 6) < q.length;

interface At {
  el: Y.XmlElement;
  offset: number;
}

/** Any Y type (Y.AbstractType<T> is invariant in its event type). */
type YType = { _item: Y.Item | null };

/** What one resolve of an anchor read: the textblocks whose text it depends on, and the quote it searched every
 * textblock for (step 3), if it got there. */
export interface Reads {
  blocks: Set<Y.XmlElement>;
  quote: string | null;
}

/** A step-3 search: the blocks holding the quote, at `epoch` and log position `seen`. */
interface Found {
  epoch: number;
  seen: number;
  blocks: Set<Y.XmlElement>;
  hit: Span | null;
  many: boolean;
}

/** Per fragment, kept across calls while held: block order and blockIds (rebuilt when `epoch` moved), block texts,
 * and step-3 searches, checked against `log` (the textblocks whose text changed since the last epoch). */
interface Memo {
  frag: Y.XmlFragment;
  doc: Y.Doc;
  off: () => void;
  epoch: number;
  built: number;
  list: Y.XmlElement[];
  ids: Map<string, Y.XmlElement>;
  texts: WeakMap<Y.XmlElement, string>;
  log: Y.XmlElement[];
  found: Map<string, Found>;
}

const LOG_MAX = 4096;

const memos = new WeakMap<Y.XmlFragment, Memo>();
const holders = new WeakMap<Y.XmlFragment, number>();
const sizeOf = (c: unknown) => (c instanceof Y.XmlText ? c.length : 1);
const isTextblock = (t: unknown): t is Y.XmlElement => t instanceof Y.XmlElement && TEXTBLOCKS.has(t.nodeName);

/** What a Y change makes stale: one textblock's text, or (children of a container, a blockId) the block index. */
function forget(m: Memo, type: unknown, keys: Set<string | null>): void {
  const block = type instanceof Y.XmlText ? type.parent : type;
  if (isTextblock(block)) {
    m.texts.delete(block);
    m.log.push(block);
  }
  const structural = keys.has("blockId") || (keys.has(null) && !isTextblock(type) && !(type instanceof Y.XmlText));
  if (structural || m.log.length > LOG_MAX) newEpoch(m);
}

function newEpoch(m: Memo): void {
  m.epoch += 1;
  m.log = [];
  m.found.clear();
}

/** The cache for `frag`: kept (and kept fresh by a listener on the doc, run before observers so the editor's y-sync
 * observer reads fresh texts) only while held; otherwise built for this one call. */
function memo(frag: Y.XmlFragment, doc: Y.Doc): Memo {
  const kept = memos.get(frag);
  if (kept) return kept;
  const m: Memo = { frag, doc, off: () => {}, epoch: 0, built: -1, list: [], ids: new Map(), texts: new WeakMap(), log: [], found: new Map() };
  if (!holders.get(frag)) return m;
  const on = (tr: Y.Transaction) => tr.changed.forEach((keys, type) => forget(m, type, keys));
  doc.on("beforeObserverCalls", on);
  m.off = () => doc.off("beforeObserverCalls", on);
  memos.set(frag, m);
  return m;
}

/** Keeps `frag`'s anchor cache while something reads it repeatedly (an editor, one inlineHighlights pass); the
 * last release drops it and its doc listener, so nothing outlives its reader. */
export function holdAnchors(frag: Y.XmlFragment): () => void {
  holders.set(frag, (holders.get(frag) ?? 0) + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const n = (holders.get(frag) ?? 1) - 1;
    if (n > 0) return void holders.set(frag, n);
    holders.delete(frag);
    memos.get(frag)?.off();
    memos.delete(frag);
  };
}

/** Textblocks in document order; nothing past MAX_Y_DEPTH (the schema lock shows such content as too deep). */
function collect(t: Y.XmlFragment | Y.XmlElement, m: Memo, depth = 1): void {
  for (const c of t.toArray()) {
    if (!(c instanceof Y.XmlElement)) continue;
    if (!isTextblock(c)) {
      if (depth < MAX_Y_DEPTH) collect(c, m, depth + 1);
      continue;
    }
    m.list.push(c);
    const id = c.getAttribute("blockId");
    if (typeof id === "string" && !m.ids.has(id)) m.ids.set(id, c);
  }
}

function blocks(m: Memo): Y.XmlElement[] {
  if (m.built === m.epoch) return m.list;
  m.list = [];
  m.ids = new Map();
  collect(m.frag, m);
  m.built = m.epoch;
  return m.list;
}

/** Plain text of a textblock: an inline node is one space, as in the quote. */
function textOf(m: Memo, el: Y.XmlElement): string {
  let s = m.texts.get(el);
  if (s !== undefined) return s;
  s = el.toArray().map((c) => (c instanceof Y.XmlText ? Y.Text.prototype.toString.call(c) : " ")).join("");
  m.texts.set(el, s);
  return s;
}

/** False when the type or anything above it was deleted (Turn into, Move and Delete re-create blocks). */
export function alive(t: YType, root: Y.XmlFragment): boolean {
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let x: YType | null = t; x !== root; x = (x._item?.parent ?? null) as YType | null) {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
    if (!x?._item || x._item.deleted) return false;
  }
  return true;
}

function byId(m: Memo, id: string): Y.XmlElement | null {
  const el = m.ids.get(id);
  if (el && alive(el, m.frag) && el.getAttribute("blockId") === id) return el;
  blocks(m);
  return m.ids.get(id) ?? null;
}

function offsetBefore(el: Y.XmlElement, stop: (c: unknown, i: number) => boolean): number {
  let n = 0;
  el.toArray().some((c, i) => stop(c, i) || ((n += sizeOf(c)), false));
  return n;
}

function textblockAt(abs: Y.AbsolutePosition): At | null {
  const t = abs.type;
  if (t instanceof Y.XmlText && isTextblock(t.parent)) return { el: t.parent, offset: offsetBefore(t.parent, (c) => c === t) + abs.index };
  if (isTextblock(t)) return { el: t, offset: offsetBefore(t, (_c, i) => i >= abs.index) };
  return null;
}

/** A position in live text, or null (none stored, as for imported comments, or its text was deleted). */
function resolve(m: Memo, json: unknown): At | null {
  if (json == null) return null;
  try {
    const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), m.doc);
    return abs && alive(abs.type, m.frag) ? textblockAt(abs) : null;
  } catch {
    return null;
  }
}

/** The textblocks from `a` to `b` in document order, with the range inside each. */
function spans(m: Memo, a: At, b: At): Span[] {
  if (a.el === b.el) return [[a.el, a.offset, b.offset]];
  const list = blocks(m);
  const i = list.indexOf(a.el);
  const j = list.indexOf(b.el);
  if (i < 0 || j <= i) return [];
  const whole = list.slice(i + 1, j).map((el): Span => [el, 0, textOf(m, el).length]);
  return [[a.el, a.offset, textOf(m, a.el).length], ...whole, [b.el, 0, b.offset]];
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

function quoted(m: Memo, found: Span[], quote: string): boolean {
  const text = squash(found.map(([el, from, to]) => textOf(m, el).slice(from, to)).join(" "));
  const q = squash(quote);
  return text === q || (nearCap(quote) && text.startsWith(q));
}

/** Step 1: the stored positions, if they still start in the anchor's block (edits inside the quote are followed;
 * a same-type move rewrites text in place under another blockId); without a blockId, if they cover the quote. */
function byPositions(m: Memo, a: InlineAnchor, reads?: Reads): Span[] | null {
  const s = resolve(m, a.start);
  const e = resolve(m, a.end);
  if (!s || !e) return null;
  const found = spans(m, s, e);
  reads?.blocks.add(s.el).add(e.el);
  for (const [el] of found) reads?.blocks.add(el);
  if (!found.some(([, from, to]) => to > from)) return null;
  if (typeof a.blockId === "string") return s.el.getAttribute("blockId") === a.blockId ? found : null;
  return !a.quote || quoted(m, found, a.quote) ? found : null;
}

/** Step 2: the occurrence of `q` in the block nearest `offset` (without one, the first). */
function nearest(m: Memo, el: Y.XmlElement, q: string, offset: number): Span | null {
  const text = textOf(m, el);
  let best = -1;
  for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + 1)) {
    if (best < 0 || Math.abs(i - offset) < Math.abs(best - offset)) best = i;
  }
  return best < 0 ? null : [el, best, best + q.length];
}

function search(m: Memo, q: string): Found {
  const f: Found = { epoch: m.epoch, seen: m.log.length, blocks: new Set(), hit: null, many: false };
  for (const el of blocks(m)) {
    const text = textOf(m, el);
    for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + 1)) {
      f.many = !!f.hit || f.many;
      f.hit ??= [el, i, i + q.length];
      f.blocks.add(el);
    }
  }
  if (f.many) f.hit = null;
  return f;
}

/** A search still holds unless a block whose text changed since held the quote, or (none or one found) now does. */
function holds(m: Memo, f: Found, q: string): boolean {
  if (f.epoch !== m.epoch) return false;
  for (let i = f.seen; i < m.log.length; i += 1) {
    const el = m.log[i];
    if (f.blocks.has(el!) || (!f.many && textOf(m, el!).includes(q))) return false;
  }
  f.seen = m.log.length;
  return true;
}

/** Step 3: the one occurrence of `q` inside a textblock anywhere; none or several = not drawn. Searched once, then
 * re-checked only against the blocks typed in since (5,000-block pages, every remote update). */
function unique(m: Memo, q: string, reads?: Reads): Span | null {
  let f = m.found.get(q);
  if (!f || !holds(m, f, q)) m.found.set(q, (f = search(m, q)));
  if (reads) {
    reads.quote = q;
    for (const el of f.blocks) reads.blocks.add(el);
  }
  return f.hit;
}

/** Where an anchor's text is now, per textblock in document order; [] = not drawn. Quotes across blocks are
 * found by their positions only. Cheap on repeat calls: texts and the block index are cached per fragment.
 * `reads` collects what the answer depends on (see `mayMove`). */
export function anchorSpans(frag: Y.XmlFragment, a: InlineAnchor, reads?: Reads): Span[] {
  const doc = frag.doc;
  if (!doc) return [];
  const m = memo(frag, doc);
  const found = byPositions(m, a, reads);
  if (found) return found;
  const q = a.quote?.trim();
  if (!q) return [];
  const block = typeof a.blockId === "string" ? byId(m, a.blockId) : null;
  if (block) reads?.blocks.add(block);
  const hit = (block && nearest(m, block, q, a.offset ?? 0)) || unique(m, q, reads);
  return hit ? [hit] : [];
}

/** A reader's place in `frag`'s change log (one cache, one epoch, a log position). */
export interface Mark {
  memo: object;
  epoch: number;
  seen: number;
}

/** Where the change log of `frag` stands now; null while nothing holds its cache. */
export function markOf(frag: Y.XmlFragment): Mark | null {
  const m = memos.get(frag);
  return m ? { memo: m, epoch: m.epoch, seen: m.log.length } : null;
}

/** The textblocks whose text changed since `mark`, or null when anything else may have changed: blocks added,
 * removed, moved or given another blockId, more changes than the log keeps, or the cache let go of. */
export function changedSince(frag: Y.XmlFragment, mark: Mark | null): Y.XmlElement[] | null {
  const m = memos.get(frag);
  if (!m || !mark || mark.memo !== m || mark.epoch !== m.epoch) return null;
  return [...new Set(m.log.slice(mark.seen))];
}

/** Whether text changes in `changed` alone (no block added, removed or moved) could give an anchor that read `reads`
 * another answer: it read one of those blocks, or searched every block for a quote one of them now holds. */
export function mayMove(frag: Y.XmlFragment, reads: Reads, changed: readonly Y.XmlElement[]): boolean {
  const m = memos.get(frag);
  if (!m) return true;
  return changed.some((el) => reads.blocks.has(el) || (reads.quote !== null && textOf(m, el).includes(reads.quote)));
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
