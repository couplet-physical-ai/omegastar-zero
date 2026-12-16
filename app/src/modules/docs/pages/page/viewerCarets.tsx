// Other people's carets and selections for a view-level reader (no editor): their awareness `cursor` (Yjs relative
// positions, as y-tiptap publishes them) mapped onto the static DOM and drawn in one still layer, redrawn only when
// a cursor, the text or the layout changed. Lives in the live layer chunk, never on the page's paint path.
// Someone whose editor lost focus keeps their caret where it was, dimmed and unlabelled (y-tiptap's lastSelection).

import { useEffect, useLayoutEffect, useRef, type MutableRefObject, type RefObject } from "react";
import * as Y from "yjs";
import type { Awareness } from "y-protocols/awareness";
import { TEXTBLOCKS } from "../../editor/textblocks";
import { inkOn } from "../../editor/impl/carets";
import { viewColors } from "../../editor/impl/roomView";
import { userColor } from "./presence";
import "./viewerCarets.css";

/** A place in a textblock: each character and each inline node counts 1 (as comment anchors). */
export interface Place {
  blockId: string;
  offset: number;
}

type Cursor = { anchor?: unknown; head?: unknown };
type Last = Cursor & { focused?: unknown };
type Peer = { user?: { id?: string; name?: string; color?: string }; agent?: { name?: string }; cursor?: Cursor | null; lastSelection?: { default?: Last | null } | null };

/** Where to draw a peer: their live cursor, or the last one of an editor that lost focus (head only, dimmed). */
export function caretOf(s: Peer | null | undefined): { at: Cursor; dim: boolean } | null {
  if (s?.cursor) return { at: s.cursor, dim: false };
  const last = s?.lastSelection?.default;
  return last?.focused === false && last.head != null ? { at: { anchor: last.head, head: last.head }, dim: true } : null;
}

const isTextblock = (t: unknown): t is Y.XmlElement => t instanceof Y.XmlElement && TEXTBLOCKS.has(t.nodeName);
const sizeOf = (c: unknown) => (c instanceof Y.XmlText ? c.length : 1);
const isHex = (c: unknown): c is string => typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c);

function offsetBefore(el: Y.XmlElement, stop: (c: unknown, i: number) => boolean): number {
  let n = 0;
  el.toArray().some((c, i) => stop(c, i) || ((n += sizeOf(c)), false));
  return n;
}

/** One end of a peer's cursor: its textblock and place there, or null (not in a textblock, deleted, garbage). */
export function placeOf(ydoc: Y.Doc, json: unknown): Place | null {
  if (json == null) return null;
  try {
    const abs = Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(json), ydoc);
    const t = abs?.type;
    const el = t instanceof Y.XmlText ? t.parent : t;
    const blockId = isTextblock(el) ? el.getAttribute("blockId") : undefined;
    if (!abs || !isTextblock(el) || typeof blockId !== "string") return null;
    const offset = t === el ? offsetBefore(el, (_c, i) => i >= abs.index) : offsetBefore(el, (c) => c === t) + abs.index;
    return { blockId, offset };
  } catch {
    return null;
  }
}

type Point = [node: Node, offset: number];

/** An inline node (mention, emoji, …) or a hard break: one position, its own DOM never walked. */
const isAtom = (el: Element) => el.classList.contains("os-node") || (el.tagName === "BR" && !el.classList.contains("ProseMirror-trailingBreak"));
const indexIn = (n: Node) => Array.prototype.indexOf.call(n.parentNode!.childNodes, n) as number;

function seek(n: Node, left: number): Point | number {
  for (const c of n.childNodes) {
    if (c.nodeType === Node.TEXT_NODE) {
      const len = c.textContent!.length;
      if (left <= len) return [c, left];
      left -= len;
    } else if (c instanceof Element && isAtom(c)) {
      if (left === 0) return [n, indexIn(c)];
      left -= 1;
    } else if (c instanceof Element) {
      const r = seek(c, left);
      if (typeof r !== "number") return r;
      left = r;
    }
  }
  return left;
}

/** The DOM point of `p` in the static render under `root` (past the end: the block's end), or null if not drawn. */
export function domPoint(root: ParentNode, p: Place): Point | null {
  const el = root.querySelector(`[data-block-id="${CSS.escape(p.blockId)}"]`);
  if (!el) return null;
  const box = el.querySelector("[data-node-view-content]") ?? el;
  const r = seek(box, Math.max(0, p.offset));
  return typeof r === "number" ? [box, box.childNodes.length] : r;
}

// ---------- drawing ----------

const IDLE_MS = 3000;
type Box = { left: number; top: number; width: number; height: number };

function rangeOf(a: Point, b: Point): Range {
  const r = document.createRange();
  r.setStart(...a);
  r.setEnd(...a);
  if (r.comparePoint(...b) >= 0) r.setEnd(...b);
  else r.setStart(...b);
  return r;
}

/** Where the caret stands: the collapsed range's box, else its block's first line. */
function caretBox(at: Point): DOMRect | null {
  const r = document.createRange();
  r.setStart(...at);
  r.collapse(true);
  const rect = r.getClientRects?.()[0] ?? r.getBoundingClientRect?.();
  if (rect && (rect.height || rect.top || rect.left)) return rect;
  const el = at[0] instanceof Element ? at[0] : at[0].parentElement;
  return el?.getBoundingClientRect() ?? null;
}

const px = (b: Box, base: DOMRect) => `left:${b.left - base.left}px;top:${b.top - base.top}px;width:${b.width}px;height:${b.height}px`;

type Look = { client: number; color: string; active: boolean; dim: boolean };

function caretEl(name: string, look: Look, box: Box, base: DOMRect): HTMLElement {
  const caret = document.createElement("span");
  caret.className = "dx-vcaret";
  // DOMRect's sides are getters (a spread copies none of them): name each one.
  caret.style.cssText = `${px({ left: box.left, top: box.top, width: 0, height: box.height }, base)};--caret:${look.color};--caret-ink:${inkOn(look.color)}`;
  caret.dataset.client = String(look.client);
  caret.toggleAttribute("data-active", look.active && !look.dim);
  caret.toggleAttribute("data-dim", look.dim);
  const tag = document.createElement("span");
  tag.className = "dx-vcaret-label";
  tag.textContent = name;
  caret.append(tag);
  return caret;
}

function selectionEls(range: Range, color: string, base: DOMRect): HTMLElement[] {
  return [...(range.getClientRects?.() ?? [])].filter((b) => b.width > 0).map((b) => {
    const el = document.createElement("span");
    el.className = "dx-vsel";
    el.style.cssText = `${px(b, base)};background-color:${color}33`;
    return el;
  });
}

const nameOf = (s: Peer) => (s.agent?.name ? `${s.agent.name.slice(0, 60)} (agent)` : s.user?.name?.slice(0, 60) || "Someone");
/** As the editor draws them: the room colour a peer claimed, or (none claimed) this window's view of the room rule. */
const peerColor = (s: Peer, view: string | undefined) => view ?? (isHex(s.user?.color) ? s.user.color : userColor(s.user?.id ?? ""));

interface DrawCtx {
  root: ParentNode;
  layer: HTMLElement;
  ydoc: Y.Doc;
  aw: Awareness;
  moved: Map<number, number>;
  colors?: Map<number, string>;
}

/** One peer's selection boxes and caret, or nothing when their cursor is not in drawn text. */
function peerEls(ctx: DrawCtx, client: number, s: Peer, base: DOMRect): HTMLElement[] {
  const caret = caretOf(s);
  const head = caret && placeOf(ctx.ydoc, caret.at.head);
  const h = head && domPoint(ctx.root, head);
  const box = h && caretBox(h);
  if (!caret || !h || !box) return [];
  const anchor = placeOf(ctx.ydoc, caret.at.anchor);
  const a = anchor && domPoint(ctx.root, anchor);
  const look = { client, color: peerColor(s, ctx.colors?.get(client)), dim: caret.dim, active: Date.now() - (ctx.moved.get(client) ?? 0) < IDLE_MS };
  const sel = a && (a[0] !== h[0] || a[1] !== h[1]) ? selectionEls(rangeOf(a, h), look.color, base) : [];
  return [...sel, caretEl(nameOf(s), look, box, base)];
}

export function drawCarets(ctx: DrawCtx): void {
  const base = ctx.layer.getBoundingClientRect();
  ctx.colors = viewColors(ctx.aw.getStates(), ctx.aw.clientID);
  const els: HTMLElement[] = [];
  for (const [client, s] of ctx.aw.getStates()) {
    if (client !== ctx.aw.clientID && caretOf(s as Peer)) els.push(...peerEls(ctx, client, s as Peer, base));
  }
  ctx.layer.replaceChildren(...els);
}

const cursorKey = (s: unknown) => JSON.stringify((s as Peer | undefined)?.cursor ?? null);

/** When the next label goes (IDLE_MS after its person's last move), or null. */
function nextIdle(moved: Map<number, number>): number | null {
  const left = [...moved.values()].map((t) => t + IDLE_MS - Date.now()).filter((ms) => ms > 0);
  return left.length ? Math.min(...left) : null;
}

/** The peers whose cursor moved in an awareness change (a join with a cursor counts: they just arrived). */
function movedIn(aw: Awareness, said: Map<number, string>, moved: Map<number, number>, ch: { added: number[]; updated: number[]; removed: number[] }) {
  // oxlint-disable-next-line eslint/no-unused-expressions -- an expression kept for its side effect, as in the Folio source
  for (const c of ch.removed) moved.delete(c), said.delete(c);
  for (const c of [...ch.added, ...ch.updated]) {
    const k = cursorKey(aw.getStates().get(c));
    if (said.get(c) !== k) moved.set(c, Date.now());
    said.set(c, k);
  }
}

/** The reader's jump and follow (DocEditorApi's, over these carets). */
export interface CaretCtl {
  jumpTo(client: number): boolean;
  follow(client: number | null): void;
}

/** The nearest ancestor that scrolls, else the document's scroller. */
function scrollerOf(el: HTMLElement): HTMLElement {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight) return p;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

/** A followed caret stays a fifth of the view from either edge; past that it goes a third from the top (no jitter). */
export function keepInBand(el: HTMLElement): void {
  const s = scrollerOf(el);
  const box = s === document.scrollingElement || s === document.documentElement ? { top: 0, bottom: innerHeight } : s.getBoundingClientRect();
  const top = Math.max(box.top, 0);
  const h = Math.min(box.bottom, innerHeight) - top;
  const r = el.getBoundingClientRect();
  if (r.top >= top + h / 5 && r.bottom <= top + h - h / 5) return;
  s.scrollTop += r.top - (top + h / 3);
}

const SCROLL_KEYS = new Set(["PageUp", "PageDown", "ArrowUp", "ArrowDown", "Home", "End", " "]);

/** Following one peer: their caret kept in view on every redraw; this reader scrolling, or them leaving, stops it. */
function follower(layer: HTMLElement, aw: Awareness, said: (client: number | null) => void) {
  let who: number | null = null;
  const caret = (c: number) => layer.querySelector<HTMLElement>(`.dx-vcaret[data-client="${c}"]`);
  const own = (e: Event) => (e.type !== "keydown" || SCROLL_KEYS.has((e as KeyboardEvent).key)) && set(null);
  const listen = (on: boolean) => ["wheel", "touchstart", "keydown"].forEach((t) => (on ? addEventListener : removeEventListener).call(window, t, own, true));
  function set(c: number | null) {
    if (c === who) return;
    if ((who === null) !== (c === null)) listen(c !== null);
    who = c;
    said(c);
    if (c !== null) caret(c)?.scrollIntoView({ block: "center", behavior: "auto" });
  }
  return {
    set,
    /** After a redraw: keep the followed caret in view; stop when they left the room. */
    keep() {
      if (who === null) return;
      if (!aw.getStates().has(who)) return set(null);
      const el = caret(who);
      if (el) keepInBand(el);
    },
    jump: (c: number) => (caret(c)?.scrollIntoView({ block: "center", behavior: "auto" }), !!caret(c)),
  };
}

type Props = {
  root: RefObject<HTMLElement | null>;
  ydoc: Y.Doc;
  awareness: Awareness;
  doc: unknown;
  visible: boolean;
  ctl?: MutableRefObject<CaretCtl | null>;
  onFollowChange?(client: number | null): void;
};

/** The still layer of other people's carets over a static reader; `doc` changes (a redraw) re-place them. */
export function ViewerCarets({ root, ydoc, awareness, doc, visible, ctl, onFollowChange }: Props) {
  const layer = useRef<HTMLDivElement>(null);
  const redraw = useRef<() => void>(() => {});
  const said = useRef(onFollowChange);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  said.current = onFollowChange;
  useEffect(() => {
    const el = layer.current;
    if (!el || !visible) return;
    const moved = new Map<number, number>();
    const heardKeys = new Map<number, string>([...awareness.getStates()].map(([c, s]) => [c, cursorKey(s)]));
    const follow = follower(el, awareness, (c) => said.current?.(c));
    let frame = 0;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const draw = () => {
      frame = 0;
      if (root.current) drawCarets({ root: root.current, layer: el, ydoc, aw: awareness, moved });
      follow.keep();
      clearTimeout(idle);
      const next = nextIdle(moved);
      if (next !== null) idle = setTimeout(soon, next + 1);
    };
    const soon = () => void (frame ||= requestAnimationFrame(draw));
    const heard = (ch: { added: number[]; updated: number[]; removed: number[] }) => (movedIn(awareness, heardKeys, moved, ch), soon());
    awareness.on("change", heard);
    const sized = typeof ResizeObserver === "function" ? new ResizeObserver(soon) : null;
    const page = root.current?.querySelector(".os-doc");
    if (page) sized?.observe(page);
    redraw.current = soon;
    // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
    if (ctl) ctl.current = { jumpTo: follow.jump, follow: follow.set };
    draw();
    return () => {
      awareness.off("change", heard);
      sized?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(idle);
      follow.set(null);
      if (ctl) ctl.current = null;
      redraw.current = () => {};
    };
  }, [root, ydoc, awareness, visible, ctl]);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  useLayoutEffect(() => redraw.current(), [doc]);
  return <div ref={layer} className="dx-carets" aria-hidden="true" />;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
