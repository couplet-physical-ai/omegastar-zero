// Yjs side of the recovery: the characters this client typed, by Yjs id (so they can be found after someone else's
// rewrite), and for each one whether it is still in its own block, alive in another block, or gone.
import * as Y from "yjs";
import type { Piece } from "./align";

/** Characters this client inserted: clocks [start, end) of `client`, their text, and when they were typed. */
export interface Span {
  client: number;
  start: number;
  end: number;
  text: string;
  at: number;
}

/** own: alive in its block; else: alive in another block; dead: gone with its block; legit: deleted in its block. */
export type Kind = "own" | "else" | "dead" | "legit";

export interface Seg {
  span: Span;
  start: number;
  end: number;
  kind: Kind;
  item: Y.Item | null;
}

type Del = { clock: number; len: number };

export const sub = (s: Span, a: number, b: number): Span => ({ ...s, start: a, end: b, text: s.text.slice(a - s.start, b - s.start) });

/** Neighbouring spans of one client with consecutive clocks become one (consecutive typing is one run). */
export function joinSpans(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && last.client === s.client && last.end === s.start) out[out.length - 1] = { ...last, end: s.end, text: last.text + s.text, at: Math.max(last.at, s.at) };
    else out.push(s);
  }
  return out;
}

function cut(s: Span, dels: readonly Del[], out: Span[]): void {
  let c = s.start;
  for (const d of dels) {
    const a = Math.max(d.clock, c);
    const b = Math.min(d.clock + d.len, s.end);
    if (a >= b) continue;
    if (a > c) out.push(sub(s, c, a));
    c = b;
  }
  if (c < s.end) out.push(sub(s, c, s.end));
}

/** The spans without what `ds` deleted: this client's own deletes and undos never come back. */
export function withoutDeleted(spans: readonly Span[], ds: Y.Transaction["deleteSet"]): Span[] {
  if (!ds.clients.size) return spans as Span[];
  const out: Span[] = [];
  for (const s of spans) cut(s, ds.clients.get(s.client) ?? [], out);
  return out;
}

/** The textblock element a text item sits in. */
export function elementOf(item: Y.Item | null): Y.XmlElement | null {
  const text = item?.parent;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  const el = text instanceof Y.XmlText ? text._item?.parent : null;
  return el instanceof Y.XmlElement ? el : null;
}

// oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
const isAlive = (t: { _item: Y.Item | null }): boolean => !t._item?.deleted;

function kindOf(item: Y.Item | null, blockId: string): Kind {
  const el = elementOf(item);
  if (!item || !el) return "dead";
  const home = isAlive(el) && isAlive(item.parent as Y.XmlText) && el.getAttribute("blockId") === blockId;
  if (item.deleted) return home ? "legit" : "dead";
  return home ? "own" : "else";
}

function segsOf(structs: readonly (Y.Item | Y.GC)[], span: Span, blockId: string, out: Seg[]): void {
  for (let i = Y.findIndexSS(structs as (Y.Item | Y.GC)[], span.start); i < structs.length && structs[i]!.id.clock < span.end; i += 1) {
    const st = structs[i];
    const item = st instanceof Y.Item ? st : null;
    out.push({ span, start: Math.max(st!.id.clock, span.start), end: Math.min(st!.id.clock + st!.length, span.end), kind: kindOf(item, blockId), item });
  }
}

/** Where each typed character of the spans is now, as runs of one Yjs struct each. */
export function classify(doc: Y.Doc, spans: readonly Span[], blockId: string): Seg[] {
  const out: Seg[] = [];
  for (const span of spans) segsOf(doc.store.clients.get(span.client) ?? [], span, blockId, out);
  return out;
}

/** The spans' characters whose kind passes `keep`. */
export function spansOf(segs: readonly Seg[], keep: (k: Kind) => boolean): Span[] {
  return joinSpans(segs.filter((g) => keep(g.kind)).map((g) => sub(g.span, g.start, g.end)));
}

/** The parts of `segs` of `client` inside clocks [a, b). */
export function segsIn(segs: readonly Seg[], client: number, a: number, b: number): Seg[] {
  const out: Seg[] = [];
  for (const g of segs) {
    const s = Math.max(g.start, a);
    const e = Math.min(g.end, b);
    if (g.span.client === client && s < e) out.push({ ...g, start: s, end: e });
  }
  return out;
}

function addTyped(st: Y.Item | Y.GC, fragment: Y.XmlFragment, range: [number, number], out: Map<string, Span[]>): void {
  if (!(st instanceof Y.Item) || st.deleted || !(st.content instanceof Y.ContentString)) return;
  const id = elementOf(st)?.getAttribute("blockId");
  if (typeof id !== "string" || !Y.isParentOf(fragment, st)) return;
  const start = Math.max(st.id.clock, range[0]);
  const end = Math.min(st.id.clock + st.length, range[1]);
  const span = { client: st.id.client, start, end, text: st.content.str.slice(start - st.id.clock, end - st.id.clock), at: 0 };
  out.set(id, [...(out.get(id) ?? []), span]);
}

/** Text this client inserted in `tr` inside `fragment`, by the blockId of the block it went into. */
export function insertedBy(tr: Y.Transaction, fragment: Y.XmlFragment): Map<string, Span[]> {
  const client = tr.doc.clientID;
  const range: [number, number] = [tr.beforeState.get(client) ?? 0, tr.afterState.get(client) ?? 0];
  const structs = tr.doc.store.clients.get(client);
  const out = new Map<string, Span[]>();
  if (!structs || range[0] >= range[1]) return out;
  for (let i = Y.findIndexSS(structs, range[0]); i < structs.length && structs[i]!.id.clock < range[1]; i += 1) addTyped(structs[i]!, fragment, range, out);
  return out;
}

function overlap(it: Y.Item, off: number, s: Span, out: Piece[]): void {
  const a = Math.max(it.id.clock, s.start);
  const b = Math.min(it.id.clock + it.length, s.end);
  if (it.id.client !== s.client || a >= b) return;
  const p = { off: off + a - it.id.clock, len: b - a, clock: a, client: s.client };
  const last = out[out.length - 1];
  if (last && last.client === p.client && last.off + last.len === p.off && last.clock + last.len === p.clock) last.len += p.len;
  else out.push(p);
}

function textPieces(t: Y.XmlText, off: number, spans: readonly Span[], out: Piece[]): number {
  let at = off;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let it = t._start; it; it = it.right) {
    if (it.deleted || !it.countable) continue;
    for (const s of spans) overlap(it, at, s, out);
    at += it.length;
  }
  return at;
}

/** Where the live characters of `spans` sit in the textblock `el`, in text order (offsets as in blockText). */
export function piecesIn(el: Y.XmlElement, spans: readonly Span[], size: (t: Y.AbstractType<unknown>) => number): Piece[] {
  const out: Piece[] = [];
  let off = 0;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
  for (let it = el._start; it; it = it.right) {
    if (it.deleted || !(it.content instanceof Y.ContentType)) continue;
    const child = it.content.type as Y.AbstractType<unknown>;
    off = child instanceof Y.XmlText ? textPieces(child, off, spans, out) : off + size(child);
  }
  return out;
}

function noteRefs(item: Y.Item, me: number, known: Map<number, number>): void {
  for (const ref of [item.origin, item.rightOrigin]) if (ref?.client === me) known.set(item.id.client, Math.max(known.get(item.id.client) ?? 0, ref.clock + 1));
}

/** Proof of what each peer had seen: its new items name this client's characters as neighbours, and Yjs delivers one
 * client's changes in order, so that peer knew all of this client's clocks below the highest one named. */
export function seenBy(tr: Y.Transaction, known: Map<number, number>): void {
  const me = tr.doc.clientID;
  tr.afterState.forEach((end, client) => {
    const from = tr.beforeState.get(client) ?? 0;
    const structs = tr.doc.store.clients.get(client);
    if (client === me || from >= end || !structs) return;
    for (let i = Y.findIndexSS(structs, from); i < structs.length; i += 1) if (structs[i] instanceof Y.Item) noteRefs(structs[i] as Y.Item, me, known);
  });
}

/** Blocks a local Yjs transaction changed, by blockId. */
export function touchedIds(tr: Y.Transaction): Set<string> {
  const ids = new Set<string>();
  tr.changed.forEach((_keys, type) => {
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
    const el = type instanceof Y.XmlText ? type._item?.parent : type;
    const id = el instanceof Y.XmlElement ? el.getAttribute("blockId") : undefined;
    if (typeof id === "string") ids.add(id);
  });
  return ids;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
