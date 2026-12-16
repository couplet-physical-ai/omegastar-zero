// The room, beyond carets: a peer's name on hovering their selection, jump to and follow a peer's caret, and the range
// someone is commenting on (awareness `commenting`, never the doc) drawn in their colour with "<name> is commenting".
import { Extension } from "@tiptap/core";
import type { Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import * as Y from "yjs";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from "@tiptap/y-tiptap";
import type { Awareness } from "y-protocols/awareness";
import { caretLabel, inkOn, isHex } from "./carets";
import { isRelPos } from "./presence";

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);
type YState = { type: Y.XmlFragment; doc: Y.Doc; binding: { mapping: Map<unknown, unknown> } | null };
const yState = (state: EditorState) => ySyncPluginKey.getState(state) as YState | undefined;

const caretOf = (view: EditorView, client: number) => view.dom.querySelector<HTMLElement>(`.os-caret[data-client="${client}"]`);

/* Hover: a peer's selection shows their caret label, as hovering the caret does. */

function hoverPeer(view: EditorView, e: Event, on: boolean): false {
  const el = (e.target as Element | null)?.closest?.(".os-remote-selection[data-client], .os-commenting[data-client]");
  const client = el?.getAttribute("data-client");
  if (client) caretOf(view, Number(client))?.toggleAttribute("data-hover", on);
  return false;
}

const hoverPlugin = () =>
  new Plugin({ props: { handleDOMEvents: { mouseover: (view, e) => hoverPeer(view, e, true), mouseout: (view, e) => hoverPeer(view, e, false) } } });

/* Hidden: peers keep this person's last caret (dimmed) while they are away, and lose it after a minute hidden. */

export const HIDDEN_CARET_MS = 60_000;

/** While this window is hidden (the host's `visible`, or the tab), its caret and last selection go after a minute. */
export function dropCaretWhenHidden(aw: Awareness, visible: boolean): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const drop = () => {
    timer = null;
    if (!aw.getLocalState()) return;
    aw.setLocalStateField("cursor", null);
    aw.setLocalStateField("lastSelection", null);
  };
  const check = () => {
    const hidden = !visible || document.visibilityState === "hidden";
    if (hidden && !timer) timer = setTimeout(drop, HIDDEN_CARET_MS);
    if (!hidden && timer) clearTimeout(timer);
    if (!hidden) timer = null;
  };
  document.addEventListener("visibilitychange", check);
  check();
  return () => {
    document.removeEventListener("visibilitychange", check);
    if (timer) clearTimeout(timer);
  };
}

/* Commenting: this client's range while its comment composer is open; peers' ranges drawn. */

const commentingKey = new PluginKey<DecorationSet>("osCommenting");

/** Publishes (or clears) the selection as the range this person is commenting on. */
export function setCommenting(editor: Editor, aw: Awareness, on: boolean): void {
  const ys = yState(editor.state);
  const { from, to } = editor.state.selection;
  if (!on || !ys?.binding || from === to) return void (aw.getLocalState()?.commenting != null && aw.setLocalStateField("commenting", null));
  const rel = (pos: number) => Y.relativePositionToJSON(absolutePositionToRelativePosition(pos, ys.type, ys.binding!.mapping as never));
  aw.setLocalStateField("commenting", { anchor: rel(from), head: rel(to) });
}

function labelWidget(user: Json): HTMLElement {
  const wrap = document.createElement("span");
  wrap.className = "os-commenting-at";
  const tag = document.createElement("span");
  tag.className = "os-caret-label os-commenting-label";
  tag.textContent = `${caretLabel(user)} is commenting`;
  if (isHex(user.color)) {
    wrap.style.setProperty("--caret", user.color);
    wrap.style.setProperty("--caret-ink", inkOn(user.color));
  }
  wrap.append(tag);
  return wrap;
}

function absolute(ys: YState, rel: unknown): number | null {
  if (!isRelPos(rel)) return null;
  return relativePositionToAbsolutePosition(ys.doc, ys.type, Y.createRelativePositionFromJSON(rel), ys.binding!.mapping as never);
}

/** A peer's commenting range as decorations: the range at low alpha in their colour, the label at its start. */
function peerRange(ys: YState, s: Json, client: number, size: number): Decoration[] {
  const c = s.commenting;
  const user = isObj(s.user) ? s.user : {};
  if (!isObj(c)) return [];
  const [a, b] = [absolute(ys, c.anchor), absolute(ys, c.head)];
  if (a === null || b === null || a === b) return [];
  const [from, to] = [Math.max(0, Math.min(a, b)), Math.min(size, Math.max(a, b))];
  const color = isHex(user.color) ? user.color : "#888888";
  const attrs = { class: "os-commenting", style: `background-color: ${color}33`, "data-client": String(client) };
  return [Decoration.inline(from, to, attrs), Decoration.widget(from, () => labelWidget(user), { side: -1, key: `commenting-${client}-${color}` })];
}

function commentingDecos(state: EditorState, aw: Awareness): DecorationSet {
  const ys = yState(state);
  if (!ys?.binding) return DecorationSet.empty;
  const out: Decoration[] = [];
  aw.getStates().forEach((s, client) => {
    if (client !== aw.clientID && isObj(s) && s.commenting != null) out.push(...peerRange(ys, s, client, state.doc.content.size));
  });
  return out.length ? DecorationSet.create(state.doc, out) : DecorationSet.empty;
}

function commentingPlugin(aw: Awareness): Plugin<DecorationSet> {
  return new Plugin<DecorationSet>({
    key: commentingKey,
    state: {
      init: () => DecorationSet.empty,
      apply: (tr, prev, _old, state) => (tr.getMeta(commentingKey) ? commentingDecos(state, aw) : prev.map(tr.mapping, tr.doc)),
    },
    props: { decorations: (state) => commentingKey.getState(state) },
    view: (view) => {
      let frame = 0;
      const redraw = () => {
        frame = 0;
        if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(commentingKey, true));
      };
      // A redraw only when someone comments or a drawn range may go: cursor moves alone cost nothing here.
      const anyone = () => [...aw.getStates().entries()].some(([c, st]) => c !== aw.clientID && isObj(st) && st.commenting != null);
      const changed = () => void ((anyone() || commentingKey.getState(view.state) !== DecorationSet.empty) && (frame ||= requestAnimationFrame(redraw)));
      aw.on("change", changed);
      changed();
      return {
        destroy: () => {
          aw.off("change", changed);
          cancelAnimationFrame(frame);
          if (aw.getLocalState()?.commenting != null) aw.setLocalStateField("commenting", null);
        },
      };
    },
  });
}

/* Jump and follow. */

/** Scrolls a peer's caret into view; false when that client has no caret in this doc. */
export function jumpTo(view: EditorView, client: number, block: ScrollLogicalPosition = "center"): boolean {
  const caret = caretOf(view, client);
  if (!caret) return false;
  caret.scrollIntoView({ block, inline: "nearest" });
  return true;
}

type Scroller = { el: Element; top: number; h: number };

/** The nearest ancestor that scrolls and overflows, else the page. */
function scrollerOf(el: HTMLElement): Scroller {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return { el: p, top: p.getBoundingClientRect().top, h: p.clientHeight };
  }
  const root = document.scrollingElement ?? document.documentElement;
  return { el: root, top: 0, h: window.innerHeight || root.clientHeight };
}

/** Follow's band: the caret stays at least a fifth of the view from either edge; once it leaves, it goes a third down
 * (the reader's viewerCarets keepInBand does the same). Inside the band nothing moves, so typing never jitters. */
export function keepInBand(caret: HTMLElement): boolean {
  const s = scrollerOf(caret);
  const r = caret.getBoundingClientRect();
  if (r.top >= s.top + s.h / 5 && r.bottom <= s.top + s.h - s.h / 5) return false;
  s.el.scrollTop += r.top - (s.top + s.h / 3);
  return true;
}

type Changes = { added: number[]; updated: number[]; removed: number[] };

/** Following one peer: their caret stays in the band as it moves, until this person types, clicks or presses Esc. */
export class Follow {
  private client: number | null = null;
  private frame = 0;

  constructor(
    private view: EditorView,
    private aw: Awareness,
    private changed: (client: number | null) => void,
  ) {}

  private onAwareness = ({ updated, removed }: Changes) => {
    if (this.client === null) return;
    if (removed.includes(this.client)) return this.set(null);
    if (updated.includes(this.client)) this.frame ||= requestAnimationFrame(this.keep);
  };

  private keep = () => {
    this.frame = 0;
    const caret = this.client === null || this.view.isDestroyed ? null : caretOf(this.view, this.client);
    if (caret) keepInBand(caret);
  };

  private onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape" || this.view.dom.contains(e.target as Node)) this.set(null);
  };

  private onPointer = (e: Event) => {
    if (this.view.dom.contains(e.target as Node)) this.set(null);
  };

  /** Starts following `client` (null stops); the host hears every change through `changed`. */
  set(client: number | null): void {
    if (client === this.client) return;
    if (this.client === null && client !== null) this.listen(true);
    if (client === null) this.listen(false);
    this.client = client;
    if (client !== null) jumpTo(this.view, client);
    this.changed(client);
  }

  private listen(on: boolean): void {
    if (on) {
      window.addEventListener("keydown", this.onKey, true);
      window.addEventListener("pointerdown", this.onPointer, true);
      return void this.aw.on("change", this.onAwareness);
    }
    window.removeEventListener("keydown", this.onKey, true);
    window.removeEventListener("pointerdown", this.onPointer, true);
    this.aw.off("change", this.onAwareness);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  destroy(): void {
    if (this.client !== null) this.listen(false);
    this.client = null;
  }
}

/** The selection hover and the commenting ranges, for the editor's lifetime. */
export const Multiplayer = Extension.create<{ awareness: Awareness | null }>({
  name: "osMultiplayer",
  addOptions: () => ({ awareness: null }),
  addProseMirrorPlugins() {
    return this.options.awareness ? [hoverPlugin(), commentingPlugin(this.options.awareness)] : [];
  },
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
