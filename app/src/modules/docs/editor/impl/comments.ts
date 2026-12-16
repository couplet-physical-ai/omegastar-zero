// Inline comment anchors (from addInlineCommentAnchor) drawn as inline decorations. Local edits map the decorations;
// remote updates and new thread lists find the text again (../anchors.ts, shared with DocStatic highlights).
import { Extension } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import * as Y from "yjs";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey, type ProsemirrorBinding } from "@tiptap/y-tiptap";
import type { EditorView } from "@tiptap/pm/view";
import { anchorSpans, clipQuote, type Span } from "../anchors";
import { anchorReporter, splitPlaced } from "../anchorReport";
import { blockCaret } from "./caretKeep";
import type { AnchorsResolved, CommentSelection, InlineAnchor, InlineThread } from "../types";

export interface Threads {
  list: InlineThread[];
  active: string | null;
}

const key = new PluginKey<DecorationSet>("osComments");
const META = "osCommentThreads";

/** Where a textblock's content starts in the editor doc (y-sync's mapping turns the Y element into a position). */
function contentStart(binding: ProsemirrorBinding, el: Y.XmlElement): number | null {
  try {
    const rel = Y.createRelativePositionFromTypeIndex(el, 0);
    return relativePositionToAbsolutePosition(binding.doc, binding.type as Y.XmlFragment, rel, binding.mapping);
  } catch {
    return null;
  }
}

type Range = { from: number; to: number };

/** The editor range of found spans (first block's part to last block's part), or null when nothing to draw. */
function rangeOfSpans(state: EditorState, binding: ProsemirrorBinding, found: Span[]): Range | null {
  const first = found[0];
  const last = found[found.length - 1];
  if (!first) return null;
  const a = contentStart(binding, first[0]);
  const z = last![0] === first[0] ? a : contentStart(binding, last![0]);
  if (a === null || z === null) return null;
  const r = { from: a + first[1], to: z + last![2] };
  return r.to > r.from && r.to <= state.doc.content.size ? r : null;
}

function rangeOf(state: EditorState, anchor: InlineAnchor): Range | null {
  const binding = ySyncPluginKey.getState(state)?.binding;
  return binding ? rangeOfSpans(state, binding, anchorSpans(binding.type as Y.XmlFragment, anchor)) : null;
}

const drawable = (th: InlineThread, t: Threads) => !th.resolved || th.id === t.active;

function build(state: EditorState, t: Threads): DecorationSet {
  const decos: Decoration[] = [];
  for (const th of t.list) {
    const active = th.id === t.active;
    const r = drawable(th, t) ? rangeOf(state, th.anchor) : null;
    if (!r) continue;
    const { from, to } = r;
    const cls = `os-comment${active ? " is-active" : ""}${th.resolved ? " is-resolved" : ""}`;
    decos.push(Decoration.inline(from, to, { class: cls, "data-thread": th.id }, { thread: th.id, active }));
  }
  return DecorationSet.create(state.doc, decos);
}

/** Transactions y-sync made from Y changes (remote edits, Y undo, the first render) rebuild the whole doc. */
const isRemote = (tr: Transaction) => tr.docChanged && !!tr.getMeta(ySyncPluginKey);

/** The thread under a document position: the shortest anchor wins (nested comments). */
export function threadAt(state: EditorState, pos: number): string | null {
  const found = key.getState(state)?.find(pos, pos) ?? [];
  let best: Decoration | null = null;
  for (const d of found) if (!best || d.to - d.from < best.to - best.from) best = d;
  return (best?.spec as { thread?: string } | undefined)?.thread ?? null;
}

declare module "@tiptap/core" {
  interface Storage {
    osComments: Threads;
  }
}

export interface CommentOptions {
  onClick: (threadId: string) => void;
  onResolved?: (result: AnchorsResolved) => void;
}

const UNSET: InlineThread[] = [];

/** Every thread's placement (drawn or not: resolved threads count too), and whether a drawn range differs from the
 * resolver's (a local Move, drag or split mapped it elsewhere): the resolver is the truth on every client. */
function check(state: EditorState, t: Threads): { result: AnchorsResolved; stale: boolean } {
  const binding = ySyncPluginKey.getState(state)?.binding;
  const ids = t.list.map((th) => th.id);
  if (!binding) return { result: splitPlaced(ids, () => false), stale: false };
  const drawn = new Map((key.getState(state)?.find() ?? []).map((d) => [(d.spec as { thread?: string }).thread, `${d.from}-${d.to}`]));
  const placed = new Set<string>();
  let stale = false;
  for (const th of t.list) {
    const found = anchorSpans(binding.type as Y.XmlFragment, th.anchor);
    if (found.length) placed.add(th.id);
    const r = drawable(th, t) ? rangeOfSpans(state, binding, found) : null;
    stale ||= drawable(th, t) && (r ? `${r.from}-${r.to}` : undefined) !== drawn.get(th.id);
  }
  return { result: splitPlaced(ids, (id) => placed.has(id)), stale };
}

/** onResolved once the first thread list is in, then after doc or list changes (change-only, once a frame). */
const reportView = (storage: Threads, options: CommentOptions) => (view: EditorView) => {
  const report = anchorReporter((r) => options.onResolved?.(r));
  let seen = UNSET;
  const resolve = () => {
    const { result, stale } = check(view.state, storage);
    if (stale) view.dispatch(view.state.tr.setMeta(META, true).setMeta("addToHistory", false));
    return result;
  };
  return {
    update(_v: EditorView, prev: EditorState) {
      if (storage.list === UNSET || (storage.list === seen && view.state.doc === prev.doc)) return;
      seen = storage.list;
      report.schedule(resolve);
    },
    destroy: () => report.stop(),
  };
};

export const CommentAnchors = Extension.create<CommentOptions, Threads>({
  name: "osComments",
  addOptions: () => ({ onClick: () => {} }),
  addStorage: () => ({ list: UNSET, active: null }),
  addProseMirrorPlugins() {
    const storage = this.storage;
    const options = this.options;
    return [
      new Plugin<DecorationSet>({
        key,
        state: {
          init: () => DecorationSet.empty,
          apply(tr, set, _old, next) {
            if (tr.getMeta(META) || (isRemote(tr) && storage.list.length)) return build(next, storage);
            return tr.docChanged ? set.map(tr.mapping, tr.doc) : set;
          },
        },
        view: reportView(storage, options),
        props: {
          decorations: (state) => key.getState(state),
          handleClick(view, pos) {
            const id = threadAt(view.state, pos);
            if (id) options.onClick(id);
            return false;
          },
        },
      }),
    ];
  },
});

/** Push a new thread list / active thread into the editor (one transaction, not added to history). */
export function setThreads(view: { state: EditorState; dispatch(tr: Transaction): void }, storage: Threads, list: InlineThread[], active: string | null): void {
  storage.list = list;
  storage.active = active;
  view.dispatch(view.state.tr.setMeta(META, true).setMeta("addToHistory", false));
}

/** The selected range: the DOM selection when it lies in the editor (read-only callers), else the PM one. */
function selectedRange(view: EditorView): { from: number; to: number; rect: DOMRect | null } | null {
  const dom = view.dom.ownerDocument.getSelection();
  if (dom && dom.rangeCount && !dom.isCollapsed && view.dom.contains(dom.anchorNode) && view.dom.contains(dom.focusNode)) {
    const r = dom.getRangeAt(0);
    try {
      const a = view.posAtDOM(r.startContainer, r.startOffset);
      const b = view.posAtDOM(r.endContainer, r.endOffset);
      if (b > a) return { from: a, to: b, rect: typeof r.getBoundingClientRect === "function" ? r.getBoundingClientRect() : null };
    } catch {
      /* fall back to the editor selection */
    }
  }
  const { from, to, empty } = view.state.selection;
  return empty ? null : { from, to, rect: null };
}

function coordsRect(view: EditorView, from: number, to: number): DOMRect {
  try {
    const a = view.coordsAtPos(from);
    const b = view.coordsAtPos(to);
    return new DOMRect(Math.min(a.left, b.left), a.top, Math.max(1, Math.abs(b.right - a.left)), Math.max(1, b.bottom - a.top));
  } catch {
    return new DOMRect();
  }
}

function blockIdsBetween(view: EditorView, from: number, to: number): string[] {
  const ids: string[] = [];
  view.state.doc.nodesBetween(from, to, (node) => {
    if (typeof node.attrs.blockId === "string") ids.push(node.attrs.blockId);
    return !node.isTextblock;
  });
  return ids;
}

/** Anchor + quote + rect for the current selection, or null (nothing selected, or no Yjs binding). */
export function commentSelection(view: EditorView): CommentSelection | null {
  const range = selectedRange(view);
  const binding = ySyncPluginKey.getState(view.state)?.binding;
  if (!range || !binding) return null;
  const frag = binding.type as Y.XmlFragment;
  const start = Y.relativePositionToJSON(absolutePositionToRelativePosition(range.from, frag, binding.mapping));
  const end = Y.relativePositionToJSON(absolutePositionToRelativePosition(range.to, frag, binding.mapping));
  const text = view.state.doc.textBetween(range.from, range.to, " ", " ");
  const rect = range.rect ?? coordsRect(view, range.from, range.to);
  const anchor = { start, end, quote: clipQuote(text), ...blockCaret(view.state.doc, range.from) };
  return { anchor, text, rect, blockIds: blockIdsBetween(view, range.from, range.to) };
}

const isCommentKey = (e: KeyboardEvent) => (e.metaKey || e.ctrlKey) && e.altKey && !e.shiftKey && e.code === "KeyM";

/** Mod-Alt-M on a selection inside `view` calls `send` (a window listener: read-only editors are not focusable). */
export function listenCommentKey(view: EditorView, send: () => boolean): () => void {
  const onKey = (e: KeyboardEvent) => {
    if (!isCommentKey(e) || e.defaultPrevented) return;
    const sel = view.dom.ownerDocument.getSelection();
    if (!sel?.anchorNode || !view.dom.contains(sel.anchorNode)) return;
    if (!send()) return;
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener("keydown", onKey, true);
  return () => window.removeEventListener("keydown", onKey, true);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
