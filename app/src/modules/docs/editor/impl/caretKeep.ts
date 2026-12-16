// Keeps the local selection in its textblock through a peer's change: y-sync re-creates a moved or converted block,
// and y-tiptap 3.3.0 keeps the old offset when a peer types in the caret's block (see README, Known limitations).
import { Extension } from "@tiptap/core";
import type { Mark, Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Mapping } from "@tiptap/pm/transform";
import type { EditorView } from "@tiptap/pm/view";
import * as Y from "yjs";
import { ySyncPluginKey, type ProsemirrorBinding, type ProsemirrorMapping } from "@tiptap/y-tiptap";
import { alive } from "../anchors";

/** A position as its textblock's blockId and the offset in that block (characters, inline nodes count 1). */
export interface BlockCaret {
  blockId: string;
  offset: number;
}

/** Marks the selection transactions this plugin appends. */
export const caretKeepKey = new PluginKey("osCaretKeep");

export function blockCaret(doc: PMNode, pos: number): BlockCaret | null {
  const $p = doc.resolve(pos);
  const id = $p.parent.attrs.blockId;
  return $p.parent.isTextblock && typeof id === "string" ? { blockId: id, offset: $p.parentOffset } : null;
}

type Block = { pos: number; node: PMNode };

/** A text selection inside one textblock with a blockId (a caret or a range in it), as offsets in that block. */
interface Kept {
  blockId: string;
  anchor: number;
  head: number;
  node: PMNode;
  /** Where the top-level node holding the block started, and the child indices from it down to the block. */
  top: number;
  path: number[];
}

function keptOf(state: EditorState): Kept | null {
  const sel = state.selection;
  if (!(sel instanceof TextSelection) || sel.$anchor.start() !== sel.$head.start()) return null;
  const $h = sel.$head;
  const blockId: unknown = $h.parent.attrs.blockId;
  if (!$h.parent.isTextblock || typeof blockId !== "string") return null;
  const path = Array.from({ length: $h.depth - 1 }, (_, i) => $h.index(i + 1));
  return { blockId, anchor: sel.$anchor.parentOffset, head: $h.parentOffset, node: $h.parent, top: $h.before(1), path };
}

/** y-sync applied a peer's change (y-undo also goes through y-sync, but undo is this user's own action). */
function fromPeer(tr: Transaction): boolean {
  const meta = tr.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined;
  return !!meta?.isChangeOrigin && !meta.isUndoRedoOperation;
}

const inBlock = (b: Block, pos: number) => pos > b.pos && pos < b.pos + b.node.nodeSize;

function mappingOf(trs: readonly Transaction[]): Mapping {
  const m = new Mapping();
  for (const tr of trs) m.appendMapping(tr.mapping);
  return m;
}

function sizeBefore(node: PMNode, index: number): number {
  let n = 0;
  for (let i = 0; i < index; i += 1) n += node.child(i).nodeSize;
  return n;
}

/** The textblock down `path` from the top-level node at `at`, if it still has the blockId. */
function follow(doc: PMNode, at: number, kept: Kept): Block | null {
  const $at = at < doc.content.size ? doc.resolve(at) : null;
  let node = $at?.depth === 0 ? $at.nodeAfter : null;
  let pos = at;
  for (const i of kept.path) {
    if (!node || i >= node.childCount) return null;
    pos += 1 + sizeBefore(node, i);
    node = node.child(i);
  }
  return node?.isTextblock && node.attrs.blockId === kept.blockId ? { pos, node } : null;
}

/** The span of the new doc the transactions replaced (y-sync replaces whole changed top-level nodes). */
function changedSpan(m: Mapping): [number, number] | null {
  let span: [number, number] | null = null;
  m.maps.forEach((map, k) =>
    map.forEach((_a, _b, from, to) => {
      const rest = m.slice(k + 1);
      const [lo, hi] = [rest.map(from, -1), rest.map(to, 1)];
      span = span ? [Math.min(span[0], lo), Math.max(span[1], hi)] : [lo, hi];
    }),
  );
  return span;
}

function findIn(doc: PMNode, [from, to]: [number, number], blockId: string): Block | null {
  let hit: Block | null = null;
  doc.nodesBetween(from, Math.min(to, doc.content.size), (node, pos) => {
    if (!hit && node.isTextblock && node.attrs.blockId === blockId) hit = { pos, node };
    return !hit && !node.isTextblock;
  });
  return hit;
}

/** The block in the new doc: where y-sync left the selection or the old block maps to, else among the nodes the
 * change replaced (a move, a Turn into, a page rewrite), so a peer's typing never costs a walk over the doc. */
function locate(state: EditorState, trs: readonly Transaction[], kept: Kept): Block | null {
  const $h = state.selection.$head;
  if ($h.parent.isTextblock && $h.parent.attrs.blockId === kept.blockId) return { pos: $h.before(), node: $h.parent };
  const m = mappingOf(trs);
  const hit = follow(state.doc, m.map(kept.top, 1), kept);
  const span = hit ? null : changedSpan(m);
  return hit ?? (span && findIn(state.doc, span, kept.blockId));
}

/** Selection offsets in the kept block; `same`: the caret still keeps to the character it kept to. */
type Spot = { anchor: number; head: number; same: boolean };
type YAt = { el: Y.XmlElement; text: Y.XmlText | null; index: number };

/** Where a Yjs relative position points now: in a text, or in an element (an empty block); null once removed. */
function yAt(binding: ProsemirrorBinding, rel: Y.RelativePosition): YAt | null {
  const abs = Y.createAbsolutePositionFromRelativePosition(rel, binding.doc);
  const text = abs?.type instanceof Y.XmlText ? abs.type : null;
  const el = text ? text.parent : abs?.type;
  return abs && el instanceof Y.XmlElement && alive(text ?? el, binding.type) ? { el, text, index: abs.index } : null;
}

/** The ProseMirror size of Y children: a text by its length, an inline node by its node's size. */
function sizeOf(kids: readonly (Y.XmlElement | Y.XmlHook | Y.XmlText)[], mapping: ProsemirrorMapping): number | null {
  let n = 0;
  for (const k of kids) {
    const node = k instanceof Y.XmlText ? null : mapping.get(k);
    const size = k instanceof Y.XmlText ? k.length : node && !Array.isArray(node) ? node.nodeSize : null;
    if (size === null) return null;
    n += size;
  }
  return n;
}

/** The offset in block `blockId` a relative position names, summed over that block's own Y children: O(block). */
function offsetIn(binding: ProsemirrorBinding, rel: Y.RelativePosition, blockId: string): number | null {
  const at = yAt(binding, rel);
  if (!at || at.el.getAttribute("blockId") !== blockId) return null;
  const kids = at.el.toArray();
  const stop = at.text ? kids.indexOf(at.text) : at.index;
  const before = stop < 0 ? null : sizeOf(kids.slice(0, stop), binding.mapping);
  return before === null ? null : before + (at.text ? at.index : 0);
}

/** The character a caret keeps to (Yjs: the one before it) is still there; at a block start there is none. */
function keeps(binding: ProsemirrorBinding, rel: Y.RelativePosition): boolean {
  const item = rel.item && Y.getItem(binding.doc.store, rel.item);
  return !rel.item || (item instanceof Y.Item && !item.deleted);
}

/** Where y-sync's own relative positions (taken before the change) put the selection, if inside the block. */
function exact(state: EditorState, b: Block, kept: Kept): Spot | null {
  const binding = ySyncPluginKey.getState(state)?.binding as ProsemirrorBinding | undefined;
  const rel = binding?.beforeTransactionSelection;
  if (!binding || rel?.type !== "text") return null;
  try {
    const anchor = offsetIn(binding, rel.anchor, kept.blockId);
    const head = offsetIn(binding, rel.head, kept.blockId);
    if (anchor === null || head === null || Math.max(anchor, head) > b.node.content.size) return null;
    return { anchor, head, same: keeps(binding, rel.head) };
  } catch {
    // This runs inside y-sync's dispatch of the peer's change: a position Yjs can't read must never break that.
    return null;
  }
}

/** An offset through a one-region text change (common prefix and suffix kept); null inside the changed region. */
export function shiftOffset(before: string, after: string, offset: number): number | null {
  const max = Math.min(before.length, after.length);
  let p = 0;
  while (p < max && before[p] === after[p]) p += 1;
  let s = 0;
  while (s < max - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s += 1;
  if (offset <= p) return offset;
  return offset >= before.length - s ? offset + after.length - before.length : null;
}

const textOf = (n: PMNode) => n.textBetween(0, n.content.size, "", "\ufffc");

/** Fallback when the positions are gone: the offsets mapped through the block's text change; inside the changed
 * text, y-sync's choice stands if it stayed in the block, else the offsets clamp to the block. */
function mapped(state: EditorState, b: Block, kept: Kept): Spot {
  const [was, now] = [textOf(kept.node), textOf(b.node)];
  const [anchor, head] = [shiftOffset(was, now, kept.anchor), shiftOffset(was, now, kept.head)];
  if (anchor !== null && head !== null) return { anchor, head, same: true };
  const { anchor: a, head: h } = state.selection;
  if (inBlock(b, a) && inBlock(b, h)) return { anchor: a - b.pos - 1, head: h - b.pos - 1, same: false };
  const clamp = (o: number) => Math.min(o, b.node.content.size);
  return { anchor: clamp(kept.anchor), head: clamp(kept.head), same: false };
}

/** A range keeps exactly its characters: text a peer typed at its start edge stays outside, as at its end edge. */
function tight(spot: Spot, kept: Kept, now: string): Spot {
  const fwd = kept.anchor < kept.head;
  const [from, to] = fwd ? [kept.anchor, kept.head] : [kept.head, kept.anchor];
  const end = fwd ? spot.head : spot.anchor;
  if (now.slice(end - (to - from), end) !== textOf(kept.node).slice(from, to)) return spot;
  return fwd ? { ...spot, anchor: end - (to - from) } : { ...spot, head: end - (to - from) };
}

/** Where the selection belongs in `b`: y-sync's own relative positions, else the block's text change. */
function spotOf(state: EditorState, b: Block, kept: Kept): Spot {
  const found = exact(state, b, kept) ?? mapped(state, b, kept);
  return kept.anchor === kept.head ? found : tight(found, kept, textOf(b.node));
}

/** The selection at `spot`, plus the stored marks y-sync's change dropped; null when nothing differs. */
function fix(state: EditorState, b: Block, spot: Spot, marks: readonly Mark[] | null): Transaction | null {
  const [anchor, head] = [b.pos + 1 + spot.anchor, b.pos + 1 + spot.head];
  const tr = state.tr;
  if (anchor !== state.selection.anchor || head !== state.selection.head) tr.setSelection(TextSelection.create(state.doc, anchor, head));
  if (marks && anchor === head && !state.storedMarks) tr.setStoredMarks(marks);
  return tr.selectionSet || tr.storedMarksSet ? tr.setMeta(caretKeepKey, true) : null;
}

function restore(trs: readonly Transaction[], old: EditorState, state: EditorState, view: EditorView | null): Transaction | null {
  if (!view?.hasFocus() || !trs.some(fromPeer)) return null;
  const kept = keptOf(old);
  const b = kept && locate(state, trs, kept);
  if (!kept || !b) return null;
  const spot = spotOf(state, b, kept);
  // On while composing: prosemirror-view 1.42.9's selectionToDOM has no composing guard, so y-sync's stale offset
  // would move the DOM caret mid-IME. Stored marks wait: setting them ends a composition (updateStateInner).
  return fix(state, b, spot, spot.same && !view.composing ? old.storedMarks : null);
}

/** Acts only on a peer's change, only while focused, only inside the selection's own block; never writes the doc
 * (y-sync's change also drops stored marks: they come back while the caret keeps its character). */
export const CaretKeep = Extension.create({
  name: "osCaretKeep",
  addProseMirrorPlugins() {
    let view: EditorView | null = null;
    return [
      new Plugin({
        key: caretKeepKey,
        appendTransaction: (trs, old, state) => restore(trs, old, state, view),
        view(v) {
          view = v;
          return { destroy: () => void (view = null) };
        },
      }),
    ];
  },
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
