// Loading an embed swaps its poster for an iframe; the browser then moves the DOM selection and ProseMirror would
// follow it into a neighbouring block. The embed stays selected until its iframe is in (+250 ms), a key or a press.
import { NodeSelection, Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";

type Hold = { pos: number; until: number } | null;
const holdKey = new PluginKey<Hold>("osEmbedHold");
const HOLD_MS = 3000;

const SETTLE_MS = 250;
/** Per view, what stops its pending watch and timers when the view is destroyed. */
const stops = new WeakMap<EditorView, Set<() => void>>();

function later(view: EditorView, fn: () => void, ms: number): void {
  const set = stops.get(view) ?? new Set();
  stops.set(view, set);
  const stop = () => (clearTimeout(t), set.delete(stop));
  const t = setTimeout(() => (set.delete(stop), fn()), ms);
  set.add(stop);
}

/** Ends the hold shortly after the embed's iframe is in the DOM (the selection jump happens on that swap). */
function endWhenMounted(view: EditorView, pos: number): void {
  const dom = view.nodeDOM(pos);
  if (!(dom instanceof HTMLElement)) return;
  const done = () => (watch.disconnect(), later(view, () => release(view), SETTLE_MS));
  const watch = new MutationObserver(() => dom.querySelector("iframe") && done());
  watch.observe(dom, { childList: true, subtree: true });
  later(view, () => watch.disconnect(), HOLD_MS);
  stops.get(view)!.add(() => watch.disconnect());
}

/** Keeps the embed at `pos` selected while it loads. */
export function holdEmbed(view: EditorView, pos: number): void {
  const tr = view.state.tr.setMeta(holdKey, { pos, until: Date.now() + HOLD_MS });
  view.dispatch(tr.setSelection(NodeSelection.create(view.state.doc, pos)));
  endWhenMounted(view, pos);
}

function next(tr: Transaction, prev: Hold): Hold {
  const meta = tr.getMeta(holdKey) as Hold | undefined;
  if (meta !== undefined) return meta;
  return prev && tr.docChanged ? { pos: tr.mapping.map(prev.pos), until: prev.until } : prev;
}

const movedAway = (trs: readonly Transaction[]) => trs.some((t) => t.selectionSet && !t.docChanged);

function restore(trs: readonly Transaction[], state: EditorState): Transaction | null {
  const h = holdKey.getState(state);
  if (!h || Date.now() > h.until || state.selection.from === h.pos || !movedAway(trs)) return null;
  return state.doc.nodeAt(h.pos)?.type.name === "embed" ? state.tr.setSelection(NodeSelection.create(state.doc, h.pos)) : null;
}

function release(view: EditorView): boolean {
  if (!view.isDestroyed && holdKey.getState(view.state)) view.dispatch(view.state.tr.setMeta(holdKey, null));
  return false;
}

/** The embed whose play button was clicked (pointer path), as its document position. */
function clickedEmbed(view: EditorView, target: EventTarget | null): number | null {
  const el = target instanceof Element ? target.closest(".os-embed-play") : null;
  if (!el) return null;
  let at: number | null = null;
  view.state.doc.descendants((n, pos) => {
    if (at === null && n.type.name === "embed" && view.nodeDOM(pos)?.contains(el)) at = pos;
    return at === null;
  });
  return at;
}

export function embedHold(): Plugin<Hold> {
  return new Plugin<Hold>({
    key: holdKey,
    state: { init: () => null, apply: (tr, prev) => next(tr, prev) },
    view: (v) => ({ destroy: () => stops.get(v)?.forEach((stop) => stop()) }),
    appendTransaction: (trs, _old, state) => restore(trs, state),
    props: {
      handleDOMEvents: {
        keydown: (view) => release(view),
        pointerdown: (view) => release(view),
        click: (view, event) => {
          const pos = clickedEmbed(view, event.target);
          if (pos !== null) holdEmbed(view, pos);
          return false;
        },
      },
    },
  });
}
