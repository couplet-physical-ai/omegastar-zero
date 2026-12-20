// Inline content uses `XmlText` for text and elements for atoms. The reader treats unknown elements, elements missing
// a required attr, elements in code, or elements with children or deep values as opaque.
// Opaque elements stay in place; only text runs between them are edited.
//
// The server counts offsets in UTF-8 bytes; Yjs counts UTF-16 units. Exactness stays measured in bytes.
// Map each edit to the UTF-16 offset of the same character, always at a character boundary.
// Edits call `Y.Text.delete`, then insert with exact attributes. Yjs's item layout may differ: deletes remove
// formatting with no effect, and inserts skip no-op formatting.
import * as Y from "yjs";
import * as json from "../json.ts";
import type { Node } from "../model.ts";
import { repairChildrenAt, repairChildrenRaw } from "../repair.ts";
import { utf8Len } from "../rs.ts";
import { schema } from "../schema.ts";
import type { Budget } from "./budget.ts";
import { insertNode, markAttrs, setAttr } from "./emit.ts";
import { type Owners, Reader } from "./read.ts";
import { Cut, placements, windows } from "./text/place.ts";
import {
  OffsetKind,
  type Piece,
  commonPrefix,
  commonSuffix,
  offsetLen,
  pieces,
  sameUnits,
  slice,
  total,
} from "./units.ts";
import type { XmlOut } from "./values.ts";
import { bare } from "./write/deep.ts";

/** What one Yjs child of a textblock is to the writer (Rust `Kind`, crate-private). */
export type Kind = "Text" | "Atom" | "Opaque";
export const Kind = { Text: "Text", Atom: "Atom", Opaque: "Opaque" } as const satisfies Record<string, Kind>;

/** The offset unit of the Rust server's documents (yrs's default): where it told text runs apart. */
const SERVER_OFFSETS: OffsetKind = "Bytes";

/** One Yjs child of a textblock and what it reads as (`unread`: an element not read as itself, or nothing read). */
export class Seg {
  constructor(
    public y: XmlOut,
    public kind: Kind,
    public read: Node[],
    public unread: boolean,
  ) {}
}

/**
 * True when the textblock `el` (a `kind` at `depth`, read from `inner`) holds a child the reader did not read as
 * itself. Text runs never count (the offset kind only tells exact runs apart).
 */
export function hasUnread(owners: Owners, [el, inner]: [Y.XmlElement, Budget], [kind, depth]: [string, number]): boolean {
  return readSegs([owners, inner], el, [kind, depth + 1], OffsetKind.Bytes).some((s) => s.unread);
}

/**
 * Brings the inline children of `el` (a `kind` element at `depth`, read from the budget `inner`) to `new`, editing
 * only what differs.
 */
export function updateInline(
  owners: Owners,
  at: [Y.XmlElement, Budget],
  kd: [string, number],
  newNodes: readonly Node[],
): void {
  updateInlineHinted(owners, at, kd, [newNodes, undefined]);
}

/**
 * `updateInline` with `hint`: offsets in `new` for each unknown element's source marker, in source order.
 * A hint with a different length is ignored.
 */
export function updateInlineHinted(
  owners: Owners,
  [el, inner]: [Y.XmlElement, Budget],
  [kind, depth]: [string, number],
  [newNodes, hint]: [readonly Node[], readonly number[] | undefined],
): void {
  const segs = readSegs([owners, inner], el, [kind, depth + 1], SERVER_OFFSETS);
  const olds = segs.map((s) => pieces(s.read));
  const oldAll = olds.flat();
  const newAll = pieces(newNodes);
  const cut = Cut.of(oldAll, newAll);
  if (cut === undefined) return;
  const placed = placements(segs, olds, newAll, cut, marked(segs, kind, hint));
  const ws = windows(placed, olds, segs.length, cut);
  for (let x = ws.length - 1; x >= 0; x--) {
    const w = ws[x];
    if (w === undefined) continue;
    const oldSegs: [Seg, Piece[]][] = [];
    for (let i = w.ys; i < w.ye; i++) {
      const s = segs[i];
      const o = olds[i];
      if (s !== undefined && o !== undefined) oldSegs.push([s, o]);
    }
    updateWindow(el, w.ys, oldSegs, slice(newAll, w.na, w.nb));
  }
}

/** Per child, the hinted offset of each unknown element (the ones a source marks), when `hint` has one per element. */
function marked(segs: readonly Seg[], kind: string, hint: readonly number[] | undefined): (number | undefined)[] {
  const code = schema().node(kind)?.[1].code ?? false;
  const isMarked = (s: Seg): boolean => !code && s.kind === Kind.Opaque && isUnknown(s.y);
  const offsets = hint !== undefined && hint.length === segs.filter(isMarked).length ? hint : undefined;
  let next = 0;
  return segs.map((s) => {
    if (!isMarked(s) || offsets === undefined) return undefined;
    const o = offsets[next];
    next += 1;
    return o;
  });
}

/** An inline child of a textblock the reader did not read as itself, and what writing `new` keeps of it. */
export class UnreadKid {
  constructor(
    /** An element of a node type the schema does not know (it reads as nothing). */
    public unknown: boolean,
    /** What it reads as: `@Ana` for a mention without an id or an email, empty for an unknown element. */
    public text: string,
    /** The new content still holds `text` where the write puts the element (always true for empty text). */
    public kept: boolean,
    /** An element reading as nothing that no hint placed and the edit touches: its side of the edit is a guess. */
    public ambiguous: boolean,
  ) {}
}

/**
 * The unread inline children of `el` (a `kind` at `depth`, read from `inner`) as `updateInlineHinted` would place
 * them for `new`. Read-only; text runs are told apart in either offset unit.
 */
export function unreadKids(
  owners: Owners,
  [el, inner]: [Y.XmlElement, Budget],
  [kind, depth]: [string, number],
  [newNodes, hint]: [readonly Node[], readonly number[] | undefined],
): UnreadKid[] {
  const segs = readSegs([owners, inner], el, [kind, depth + 1], undefined);
  if (!segs.some((s) => s.unread)) return [];
  const olds = segs.map((s) => pieces(s.read));
  const oldAll = olds.flat();
  const newAll = pieces(newNodes);
  const cut = Cut.of(oldAll, newAll);
  let fates: [boolean, boolean][];
  if (cut !== undefined) {
    const placed = placements(segs, olds, newAll, cut, marked(segs, kind, hint));
    fates = placed.map((p): [boolean, boolean] => [p.found, p.touched && !p.hinted]);
  } else {
    fates = segs.map((): [boolean, boolean] => [true, false]);
  }
  const out: UnreadKid[] = [];
  let f = 0;
  for (let i = 0; i < segs.length && i < olds.length; i++) {
    const s = segs[i] as Seg;
    if (s.kind !== Kind.Opaque) continue;
    const fate = fates[f];
    f += 1;
    if (fate === undefined) break;
    if (s.unread) out.push(unreadKid(s, olds[i] as Piece[], fate));
  }
  return out;
}

function unreadKid(s: Seg, old: readonly Piece[], [kept, guessed]: [boolean, boolean]): UnreadKid {
  const text = plain(old);
  const ambiguous = guessed && text.length === 0;
  return new UnreadKid(isUnknown(s.y), text, kept, ambiguous);
}

function isUnknown(y: XmlOut): boolean {
  return y instanceof Y.XmlElement && schema().node(y.nodeName) === undefined;
}

function plain(ps: readonly Piece[]): string {
  const out: string[] = [];
  for (const p of ps) if (p.kind === "Text") out.push(p.text);
  return out.join("");
}

/** Reads each Yjs child of a textblock on its own (inline content fits node by node, so this is the read). */
function readSegs(
  [owners, inner]: [Owners, Budget],
  el: Y.XmlElement,
  [kind, depth]: [string, number],
  offsets: OffsetKind | undefined,
): Seg[] {
  const code = schema().node(kind)?.[1].code ?? false;
  const reader = new Reader(owners, inner);
  const out: Seg[] = [];
  for (const [y, raw] of reader.kids(el, depth)) {
    if (raw.kind === "Text") {
      const read = repairChildrenRaw(kind, raw.nodes, depth);
      const isExact = y instanceof Y.XmlText && exact(serverLen(y), pieces(read), offsets) && bare(y);
      out.push(new Seg(y, isExact ? Kind.Text : Kind.Opaque, read, false));
    } else if (raw.kind === "Element") {
      const tag = raw.node.type;
      const read = repairChildrenAt(kind, [raw.node], depth);
      const atom = !code && isAtom(read, tag) && bare(y);
      out.push(new Seg(y, atom ? Kind.Atom : Kind.Opaque, read, !atom));
    } else {
      out.push(new Seg(y, Kind.Opaque, [], true));
    }
  }
  return out;
}

/**
 * `XmlText::len` as the Rust server counted it (`OffsetKind::Bytes`): the UTF-8 bytes of its strings, and each
 * other visible item's length (an embed or an embedded type is 1).
 */
function serverLen(t: Y.XmlText): number {
  let n = 0;
  // oxlint-disable-next-line eslint/no-underscore-dangle -- yjs internal: the text's first item (counts bytes per item as yrs did)
  for (let it = t._start; it !== null; it = it.right) {
    if (it.deleted || !it.countable) continue;
    n += it.content instanceof Y.ContentString ? utf8Len(it.content.str) : it.length;
  }
  return n;
}

/**
 * A run of `len` server units reads exactly as `ps`.
 * Without a known offset kind, either byte or UTF-16 offsets may match.
 * Runs with non-string content, such as embeds, exceed the text length in both.
 */
function exact(len: number, ps: readonly Piece[], offsets: OffsetKind | undefined): boolean {
  if (offsets !== undefined) return len === offsetLen(offsets, ps);
  return len === offsetLen(OffsetKind.Bytes, ps) || len === offsetLen(OffsetKind.Utf16, ps);
}

function isAtom(read: readonly Node[], tag: string): boolean {
  const inline = schema().node(tag)?.[1].inline ?? false;
  const n = read[0];
  return read.length === 1 && n !== undefined && n.type === tag && inline && !n.isText();
}

/** A window's children as segments: one text run per `XmlText`, one atom per element. */
type NewSeg = { kind: "Text"; run: Piece[] } | { kind: "Atom"; node: Node };

function group(ps: readonly Piece[]): NewSeg[] {
  const out: NewSeg[] = [];
  for (const p of ps) {
    const last = out[out.length - 1];
    if (p.kind === "Text") {
      if (last !== undefined && last.kind === "Text") last.run.push(p);
      else out.push({ kind: "Text", run: [p] });
    } else {
      out.push({ kind: "Atom", node: p.node });
    }
  }
  return out;
}

function equal(old: [Seg, readonly Piece[]], nw: NewSeg): boolean {
  if (old[0].kind === Kind.Text && nw.kind === "Text") return sameUnits(old[1], nw.run);
  if (old[0].kind === Kind.Atom && nw.kind === "Atom") {
    const first = old[0].read[0];
    return first !== undefined && first.eq(nw.node);
  }
  return false;
}

/**
 * Equal leading and trailing segments stay.
 * Edit a middle of the same shape in place; otherwise replace it.
 * A window contains only readable text runs and atoms, never an opaque child.
 */
function updateWindow(el: Y.XmlElement, ys: number, old: readonly [Seg, Piece[]][], nw: readonly Piece[]): void {
  const ns = group(nw);
  let pre = 0;
  while (pre < old.length && pre < ns.length && equal(old[pre] as [Seg, Piece[]], ns[pre] as NewSeg)) pre++;
  const max = Math.min(old.length, ns.length) - pre;
  let suf = 0;
  while (
    suf < max &&
    equal(old[old.length - 1 - suf] as [Seg, Piece[]], ns[ns.length - 1 - suf] as NewSeg)
  ) {
    suf++;
  }
  const om = old.slice(pre, old.length - suf);
  const nm = ns.slice(pre, ns.length - suf);
  if (sameShape(om, nm)) {
    om.forEach((o, i) => editSeg(o, nm[i] as NewSeg));
    return;
  }
  const at = ys + pre;
  if (om.length > 0) el.delete(at, om.length);
  for (let i = nm.length - 1; i >= 0; i--) {
    const seg = nm[i] as NewSeg;
    if (seg.kind === "Text") insertPieces(el, at, seg.run);
    else insertNode(el, at, seg.node);
  }
}

function sameShape(om: readonly [Seg, readonly Piece[]][], nm: readonly NewSeg[]): boolean {
  return (
    om.length === nm.length &&
    om.every((o, i) => {
      const n = nm[i] as NewSeg;
      if (o[0].kind === Kind.Text && n.kind === "Text") return true;
      if (o[0].kind === Kind.Atom && n.kind === "Atom") {
        const first = o[0].read[0];
        return first !== undefined && first.type === n.node.type;
      }
      return false;
    })
  );
}

function editSeg(old: [Seg, readonly Piece[]], nw: NewSeg): void {
  const y = old[0].y;
  if (y instanceof Y.XmlText && nw.kind === "Text") {
    splice(y, old[1], nw.run);
  } else if (y instanceof Y.XmlElement && nw.kind === "Atom") {
    const o = old[0].read[0];
    if (o === undefined) return;
    for (const [k, v] of json.entries(nw.node.attrs)) {
      if (!json.eq(json.get(o.attrs, k), v)) setAttr(y, k, v);
    }
  }
}

/** Replaces only the differing middle of one `XmlText`, keeping the marks of every other character. */
function splice(xt: Y.XmlText, old: readonly Piece[], nw: readonly Piece[]): void {
  const [ot, nt] = [total(old), total(nw)];
  const p = commonPrefix(old, nw);
  const s = commonSuffix(old, nw, Math.min(ot, nt) - p);
  // Yjs offsets: the UTF-16 offsets of the characters the server addressed by byte offset.
  const start = offsetLen(OffsetKind.Utf16, slice(old, 0, p));
  const removed = offsetLen(OffsetKind.Utf16, slice(old, p, ot - s));
  inDoc(xt, () => {
    if (removed > 0) xt.delete(start, removed);
    insertRun(xt, start, slice(nw, p, nt - s));
  });
}

function insertPieces(el: Y.XmlElement, at: number, run: readonly Piece[]): void {
  const xt = new Y.XmlText();
  el.insert(Math.min(at, el.length), [xt]);
  inDoc(xt, () => insertRun(xt, 0, run));
}

/** Inserts the text pieces of `run` at `at`, each formatted exactly with its marks (any other formatting unset). */
function insertRun(xt: Y.XmlText, at: number, run: readonly Piece[]): void {
  let index = at;
  for (const piece of run) {
    if (piece.kind !== "Text") continue;
    xt.insert(index, piece.text, markAttrs(piece.marks));
    index += piece.text.length;
  }
}

/** Runs `f` in the text's document transaction (joining the caller's, so the write stays one update). */
function inDoc(xt: Y.XmlText, f: () => void): void {
  const doc = xt.doc;
  if (doc === null) throw new Error("the text is not in a Yjs document");
  doc.transact(f);
}
