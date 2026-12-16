// Puts back this client's typing that a concurrent move or Turn into displaced. Yjs has no move: y-prosemirror
// rewrites moved blocks in place (the sentence lands in the next paragraph) or rebuilds them (the insert dies).
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Node as PMNode, type Slice } from "@tiptap/pm/model";
import { AddMarkStep, AttrStep, RemoveMarkStep, ReplaceStep, type Step } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import { relativePositionToAbsolutePosition, ySyncPluginKey, type ProsemirrorBinding } from "@tiptap/y-tiptap";
import * as Y from "yjs";
import { align, ATOM, blockText, type Piece, type Placed } from "./align";
import { proofOf, textIndex } from "./later";
import { Writer, type Del } from "./write";
import type { RecoverStore } from "./store";
import { classify, insertedBy, joinSpans, piecesIn, seenBy, segsIn, spansOf, touchedIds, withoutDeleted, type Seg, type Span } from "./ytrack";

/** Typing stays tracked this long: a move made before the mover saw it can still arrive. */
export const WINDOW_MS = 30_000;
/** markSaved keeps what was typed this recently: a move made before the save may still be on its way. */
const GRACE_MS = 5_000;
const MAX_TRACKS = 64;
const MAX_BLOCKS_PER_EDIT = 8;
const MAX_CHARS = 20_000;

export const recoverKey = new PluginKey("osRecover");

export interface RecoverEnv {
  readOnly(): boolean;
  store: RecoverStore;
  now(): number;
}

/** One block's tracked typing, and the block's text as this client last saw it whole. */
export interface Track {
  blockId: string;
  spans: Span[];
  base: string;
  pieces: Piece[];
  node: PMNode | null;
  /** Caret offset in `base` when the caret was in this block. */
  caret: number | null;
  dirty: boolean;
}

interface Ins {
  pos: number;
  text: string;
  /** The part of `text` that is nowhere in the doc (the rest is alive in another block, `dels` takes it out). */
  dead: string;
  caret: boolean;
  dels: Del[];
  where: string;
}

/** Text for the notice: `all` once `dels` took its stray characters out of other blocks. `doubt`: the block may
 * hold it already. */
interface Lost {
  all: string;
  dead: string;
  dels: Del[];
  doubt?: boolean;
  /** The block it belonged in, as the notice names it. */
  where: string;
}

interface Plan {
  ins: Ins[];
  lost: Lost[];
}

type Work = { t: Track; segs: Seg[] };
type Own = { pos: number; node: PMNode; el?: Y.XmlElement };

function inlineSlice(slice: Slice): boolean {
  if (slice.openStart || slice.openEnd) return false;
  for (let i = 0; i < slice.content.childCount; i += 1) if (!slice.content.child(i).isInline) return false;
  return true;
}

/** Typing into a block without a blockId gives it one in the same dispatch (BlockIds); that is still typing. */
function textStep(step: Step, doc: PMNode): boolean {
  if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) return true;
  if (step instanceof AttrStep) return step.attr === "blockId";
  if (!(step instanceof ReplaceStep) || !inlineSlice(step.slice)) return false;
  const $from = doc.resolve(step.from);
  return $from.parent.isTextblock && $from.sameParent(doc.resolve(step.to));
}

/** Typing, deleting and formatting inside one textblock per step; anything structural is not typing. */
export const isTextEdit = (tr: Transaction): boolean => tr.steps.every((s, i) => textStep(s, tr.docs[i]!));

const meta = (tr: Transaction) => tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined;
const isRemote = (tr: Transaction): boolean => !!meta(tr)?.isChangeOrigin && !meta(tr)?.isUndoRedoOperation;

/** Every textblock with a blockId, by id (the first one when a doc briefly holds two). */
function textblocks(doc: PMNode): Map<string, { pos: number; node: PMNode }> {
  const out = new Map<string, { pos: number; node: PMNode }>();
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const id = node.attrs.blockId;
    if (typeof id === "string" && !out.has(id)) out.set(id, { pos, node });
    return false;
  });
  return out;
}

const segText = (g: Seg): string => g.span.text.slice(g.start - g.span.start, g.end - g.span.start);
const textOf = (segs: readonly Seg[], kind: Seg["kind"]): string => segs.filter((g) => g.kind === kind).map(segText).join("");

/** The parts of `segs` no piece covers (typed after the block was last read: there is no place for them). */
function outside(segs: readonly Seg[], pieces: readonly Piece[]): Seg[] {
  const ps = [...pieces].toSorted((a, b) => a.clock - b.clock);
  const out: Seg[] = [];
  for (const g of segs) {
    let c = g.start;
    for (const p of ps) {
      const a = Math.max(p.clock, c);
      const b = Math.min(p.clock + p.len, g.end);
      if (p.client !== g.span.client || a >= b) continue;
      if (a > c) out.push({ ...g, start: c, end: a });
      c = b;
    }
    if (c < g.end) out.push({ ...g, start: c, end: g.end });
  }
  return out;
}

/** The block's text as last seen, without this client's tracked typing: how the notice names a block that is gone. */
function othersText(t: Track): string {
  const mine = new Uint8Array(t.base.length);
  for (const p of t.pieces) mine.fill(1, p.off, p.off + p.len);
  let out = "";
  for (let i = 0; i < t.base.length; i += 1) if (!mine[i] && t.base[i] !== ATOM) out += t.base[i];
  return out;
}

export type Tracks = Map<string, Track>;

export class Recovery {
  /** The local dispatch y-sync writes next is plain text editing; null until a local doc change. */
  textEdit: boolean | null = null;
  sawRemote = false;
  private queued = false;
  private gone = false;
  /** Per peer: this client's clocks below this, it provably had (a fact for good, while this client's id stays). */
  private readonly seen = new Map<number, number>();
  private seenAs = -1;
  private readonly onTx = (tr: Y.Transaction) => this.onY(tr);

  /** `tracks` outlive this object: plugin views are re-made when the editor's plugins change. */
  constructor(
    private readonly view: EditorView,
    private readonly binding: ProsemirrorBinding,
    private readonly env: RecoverEnv,
    readonly tracks: Tracks,
  ) {
    binding.doc.on("afterTransaction", this.onTx);
    env.store.saved = () => this.expire(this.env.now(), GRACE_MS);
    if ([...tracks.values()].some((t) => t.dirty)) this.schedule();
  }

  destroy(): void {
    this.gone = true;
    this.binding.doc.off("afterTransaction", this.onTx);
    this.env.store.saved = () => {};
  }

  /** After each dispatch: a remote change queues a check; a local one moves the remembered caret. */
  update(state: EditorState, prev: EditorState): void {
    if (this.sawRemote) {
      this.sawRemote = false;
      this.remote();
    } else if (state.selection !== prev.selection || state.doc !== prev.doc) this.caretMoved(state);
  }

  private onY(tr: Y.Transaction): void {
    if (!(tr.changedParentTypes as Map<unknown, unknown>).has(this.binding.type)) return;
    if (tr.origin === ySyncPluginKey) this.local(tr);
    else if (tr.origin instanceof Y.UndoManager) this.prune(tr);
    else if (this.tracks.size) this.saw(tr);
  }

  private saw(tr: Y.Transaction): void {
    if (this.seenAs !== tr.doc.clientID) this.seen.clear();
    this.seenAs = tr.doc.clientID;
    seenBy(tr, this.seen);
  }

  private local(tr: Y.Transaction): void {
    const typed = this.textEdit === true;
    this.textEdit = null;
    this.clean();
    this.prune(tr);
    if (typed) this.record(tr);
    if (!this.tracks.size) return;
    for (const id of touchedIds(tr)) {
      const t = this.tracks.get(id);
      if (t && !t.dirty) this.refresh(t);
    }
  }

  private prune(tr: Y.Transaction): void {
    for (const t of this.tracks.values()) {
      t.spans = withoutDeleted(t.spans, tr.deleteSet);
      if (!t.spans.length) this.tracks.delete(t.blockId);
    }
  }

  private record(tr: Y.Transaction): void {
    const typed = insertedBy(tr, this.binding.type);
    if (!typed.size || typed.size > MAX_BLOCKS_PER_EDIT) return;
    const now = this.env.now();
    typed.forEach((spans, id) => this.add(id, spans.map((s) => ({ ...s, at: now }))));
    this.expire(now, WINDOW_MS);
  }

  private add(blockId: string, spans: Span[]): void {
    let t = this.tracks.get(blockId);
    if (!t) {
      t = { blockId, spans: [], base: "", pieces: [], node: null, caret: null, dirty: false };
      this.tracks.set(blockId, t);
      if (this.tracks.size > MAX_TRACKS) this.tracks.delete(this.tracks.keys().next().value as string);
    }
    t.spans = joinSpans([...t.spans, ...spans]);
    t.node = null;
    let size = t.spans.reduce((n, s) => n + s.text.length, 0);
    while (size > MAX_CHARS && t.spans.length > 1) size -= t.spans.shift()!.text.length;
  }

  /** Drops typing older than `keep` ms (and blocks left with none). */
  private expire(now: number, keep: number): void {
    for (const t of this.tracks.values()) {
      t.spans = t.spans.filter((s) => now - s.at < keep);
      if (!t.spans.length) this.tracks.delete(t.blockId);
    }
  }

  private size = (y: Y.AbstractType<unknown>): number => {
    const node = this.binding.mapping.get(y as Y.XmlElement);
    return node instanceof PMNode ? node.nodeSize : 1;
  };

  /** Re-reads the block's text and where the tracked characters sit in it (they are all in their own block). */
  private refresh(t: Track): void {
    const home = classify(this.binding.doc, t.spans, t.blockId).find((g) => g.kind === "own")?.item?.parent;
    // oxlint-disable-next-line eslint/no-underscore-dangle -- Yjs has no public accessor for this
    const el = home instanceof Y.XmlText ? home._item?.parent : null;
    const node = el instanceof Y.XmlElement ? this.binding.mapping.get(el) : null;
    if (!(el instanceof Y.XmlElement) || !(node instanceof PMNode) || node === t.node) return;
    t.node = node;
    t.base = blockText(node);
    t.pieces = piecesIn(el, t.spans, this.size);
  }

  private caretMoved(state: EditorState): void {
    const { empty, $head } = state.selection;
    const id = empty && $head.parent.isTextblock ? $head.parent.attrs.blockId : null;
    for (const t of this.tracks.values()) if (!t.dirty) t.caret = t.blockId === id ? $head.parentOffset : null;
  }

  private remote(): void {
    if (!this.tracks.size) return;
    for (const t of this.tracks.values()) t.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    // y-sync applies remote changes inside its mutex; a change dispatched now would never reach Yjs.
    queueMicrotask(() => this.check());
  }

  private check(): void {
    this.queued = false;
    if (this.gone || this.view.isDestroyed) return;
    this.expire(this.env.now(), WINDOW_MS);
    const work: Work[] = [];
    for (const t of this.tracks.values()) if (t.dirty) this.inspect(t, work);
    if (work.length) this.recover(work);
  }

  /** A local edit before the queued check: blocks a remote change left whole are re-read now, so typing extends them. */
  private clean(): void {
    for (const t of this.tracks.values()) {
      if (!t.dirty || classify(this.binding.doc, t.spans, t.blockId).some((g) => g.kind === "dead" || g.kind === "else")) continue;
      t.dirty = false;
      this.refresh(t);
    }
  }

  private inspect(t: Track, work: Work[]): void {
    const segs = classify(this.binding.doc, t.spans, t.blockId);
    t.spans = spansOf(segs, (k) => k !== "legit");
    if (segs.some((g) => g.kind === "dead" || g.kind === "else")) {
      work.push({ t, segs });
      return;
    }
    t.dirty = false;
    this.refresh(t);
    if (!t.spans.length) this.tracks.delete(t.blockId);
  }

  private recover(work: Work[]): void {
    const index = textblocks(this.view.state.doc);
    const owns = work.map((w) => index.get(w.t.blockId) as Own | undefined);
    this.elements(owns);
    const plan: Plan = { ins: [], lost: [] };
    work.forEach((w, i) => this.planTrack(w, owns[i], plan));
    this.apply(plan);
    for (const { t } of work) this.refresh(t);
  }

  /** The Yjs element of each block (one pass over the binding's mapping, only when something needs putting back). */
  private elements(owns: (Own | undefined)[]): void {
    const want = new Map(owns.flatMap((o) => (o ? [[o.node, o] as const] : [])));
    this.binding.mapping.forEach((node, y) => {
      const o = y instanceof Y.XmlElement && node instanceof PMNode ? want.get(node) : undefined;
      if (o) o.el = y as Y.XmlElement;
    });
  }

  private planTrack({ t, segs }: Work, own: Own | undefined, plan: Plan): void {
    if (own) this.planOwn(t, segs, own, plan);
    else this.planLost(segs, plan, othersText(t));
    t.spans = spansOf(segs, (k) => k === "own");
    t.dirty = false;
    t.node = null;
    if (!t.spans.length) this.tracks.delete(t.blockId);
  }

  /** No block has the blockId any more (deleted, or re-made with a new id): the text goes to the notice. */
  private planLost(segs: Seg[], plan: Plan, where: string): void {
    const gone = segs.filter((g) => g.kind === "dead" || g.kind === "else");
    const dead = textOf(gone, "dead");
    const dels = this.delsOf(gone);
    plan.lost.push(dels ? { all: gone.map(segText).join(""), dead, dels, where } : { all: dead, dead, dels: [], where });
  }

  private planOwn(t: Track, segs: Seg[], own: Own, plan: Plan): void {
    const stray = textOf(outside(segs, t.pieces), "dead");
    plan.lost.push({ all: stray, dead: stray, dels: [], where: own.node.textContent });
    const proof = own.el ? proofOf(textIndex(own.el, this.size)) : undefined;
    const placed = align(t.base, t.pieces, blockText(own.node), this.seen, proof);
    t.pieces.forEach((p, i) => this.planPiece(t, p, placed[i]!, own, segs, plan));
  }

  /** The characters of `p` missing from their block go back at the aligned place (from wherever they are). In doubt
   * they go to the notice instead (out of the block they strayed into): never a second copy in the page. */
  private planPiece(t: Track, p: Piece, pl: Placed, own: Own, segs: Seg[], plan: Plan): void {
    const gone = segsIn(segs, p.client, p.clock + pl.kept, p.clock + p.len).filter((g) => g.kind === "dead" || g.kind === "else");
    if (!gone.length) return;
    const [dead, where] = [textOf(gone, "dead"), own.node.textContent];
    const dels = this.delsOf(gone);
    if (!dels) return void plan.lost.push({ all: dead, dead, dels: [], where });
    if (pl.doubt) return void plan.lost.push({ all: gone.map(segText).join(""), dead, dels, doubt: true, where });
    const caret = t.caret !== null && t.caret >= p.off && t.caret <= p.off + p.len;
    plan.ins.push({ pos: own.pos + 1 + pl.at, text: gone.map(segText).join(""), dead, caret, dels, where });
  }

  /** Where the characters alive in other blocks are; null when one can't be found (then none of them move). */
  private delsOf(gone: readonly Seg[]): Del[] | null {
    const out: Del[] = [];
    for (const g of gone.filter((s) => s.kind === "else")) {
      const rel = Y.createRelativePositionFromJSON({ item: { client: g.span.client, clock: g.start }, assoc: 0 });
      const pos = relativePositionToAbsolutePosition(this.binding.doc, this.binding.type, rel, this.binding.mapping);
      if (pos === null) return null;
      out.push([pos, pos + g.end - g.start]);
    }
    return out;
  }

  /** Ordinary local edits kept out of the undo history; what could not be written goes to the notice (the caret's
   * insert last, so no later insert at the same spot pushes it). */
  private apply(plan: Plan): void {
    const w = new Writer(this.view, !this.env.readOnly(), (tr) => tr.setMeta(recoverKey, true).setMeta("addToHistory", false));
    for (const l of plan.lost) this.env.store.add(w.dels(l.dels) ? l.all : l.dead, l.where, l.doubt);
    for (const i of [...plan.ins].toSorted((x, y) => Number(x.caret) - Number(y.caret))) {
      const moved = w.dels(i.dels);
      if (moved < i.dels.length || !w.edit(i.pos, i.pos, i.text, i.caret)) this.env.store.add(moved ? i.text : i.dead, i.where);
    }
  }
}

/** The ProseMirror side: tells the tracker which local dispatches are typing and when y-sync applied a remote one. */
export function recoverPlugin(env: RecoverEnv): Plugin {
  let rec: Recovery | null = null;
  const tracks: Tracks = new Map();
  return new Plugin({
    key: recoverKey,
    appendTransaction(trs) {
      if (!rec) return null;
      for (const tr of trs) {
        if (isRemote(tr)) rec.sawRemote = true;
        else if (tr.docChanged && !meta(tr)) rec.textEdit = (rec.textEdit ?? true) && isTextEdit(tr);
      }
      return null;
    },
    view(view) {
      const binding = (ySyncPluginKey.getState(view.state) as { binding?: ProsemirrorBinding } | undefined)?.binding;
      rec = binding ? new Recovery(view, binding, env, tracks) : null;
      return {
        update: (v, prev) => rec?.update(v.state, prev),
        destroy: () => {
          rec?.destroy();
          rec = null;
        },
      };
    },
  });
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
