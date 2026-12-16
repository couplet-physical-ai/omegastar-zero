// Drag a row to move its page, with pointer events (no HTML5 drag quirks): before/after a row or onto it, a closed
// row opens after 600 ms of hovering, the column scrolls near its edges, Escape cancels. Mouse and pen only.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { Row, TreeIndex } from "../../../data/tree";
import { dropAt, isNoop, type Drop, type Zone } from "./model";
import { indexAt, rowTop, type Geometry, type Gap } from "./useVirtual";

export const OPEN_AFTER_MS = 600;
const START_PX = 5;
const EDGE_PX = 40;
const MAX_SPEED = 16;

export interface DragState {
  id: string;
  drop: Drop | null;
}

export interface DragOptions {
  enabled: boolean;
  rows(): readonly Row[];
  index(): TreeIndex;
  gap(): Gap | null;
  body(): HTMLElement | null;
  scroller(): HTMLElement | null;
  geometry(): Geometry | null;
  onStart(id: string): void;
  onDrop(id: string, drop: Drop): void;
  onExpand(id: string): void;
}

interface Gesture {
  id: string;
  x0: number;
  y0: number;
  x: number;
  y: number;
  started: boolean;
  drop: Drop | null;
  opening: string | null;
  timer?: ReturnType<typeof setTimeout>;
  speed: number;
  raf: number;
}

type Handlers = { move(e: PointerEvent): void; up(): void; cancel(): void; key(e: KeyboardEvent): void };

const zoneOf = (f: number): Zone => (f < 0.3 ? "before" : f > 0.7 ? "after" : "inside");
const same = (a: Drop | null, b: Drop | null) => a === b || (!!a && !!b && a.index === b.index && a.zone === b.zone && a.parent === b.parent && a.after === b.after);
const isPlain = (e: ReactPointerEvent) => e.button === 0 && e.pointerType !== "touch" && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;

export function useDrag(o: DragOptions) {
  const live = useRef(o);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  live.current = o;
  const g = useRef<Gesture | null>(null);
  const ghost = useRef<HTMLDivElement | null>(null);
  const swallow = useRef(false);
  const [drag, setDrag] = useState<DragState | null>(null);

  /** The drop under the pointer now (null over the tree's top edge, into its own pages, or where it already is). */
  const target = useCallback((s: Gesture): Drop | null => {
    // oxlint-disable-next-line eslint/no-shadow -- the inner name is the same thing, as in the Folio source
    const o = live.current;
    const el = o.body();
    const geo = o.geometry();
    const node = o.index().byId.get(s.id);
    if (!el || !geo || !node) return null;
    const y = s.y - el.getBoundingClientRect().top;
    if (y < 0) return null;
    const gap = o.gap();
    const i = indexAt(y, geo.rowH, gap);
    const d = dropAt(o.index(), o.rows(), i, zoneOf((y - rowTop(i, geo.rowH, gap)) / geo.rowH), s.id);
    return d && !isNoop(o.index(), node, d) ? d : null;
  }, []);

  /** A closed row with pages under it opens when a drag rests on it. */
  const openLater = useCallback((s: Gesture, d: Drop | null) => {
    const row = d?.zone === "inside" ? live.current.rows()[d.index] : undefined;
    const id = row && row.hasChildren && !row.expanded ? row.node.id : null;
    if (id === s.opening) return;
    clearTimeout(s.timer);
    s.opening = id;
    if (id) s.timer = setTimeout(() => (live.current.onExpand(id), (s.opening = null)), OPEN_AFTER_MS);
  }, []);

  const retarget = useCallback(() => {
    const s = g.current;
    if (!s?.started) return;
    const d = target(s);
    openLater(s, d);
    if (same(s.drop, d)) return;
    s.drop = d;
    setDrag({ id: s.id, drop: d });
  }, [target, openLater]);

  const placeGhost = useCallback(() => {
    const s = g.current;
    if (s && ghost.current) ghost.current.style.transform = `translate(${s.x + 14}px, ${s.y + 10}px)`;
  }, []);

  /** Near the column's top or bottom edge the column scrolls, faster nearer the edge, until it can't go further. */
  const tick = useCallback(() => {
    const s = g.current;
    const sc = live.current.scroller();
    if (!s || !sc || !s.speed) return void (s && (s.raf = 0));
    const was = sc.scrollTop;
    sc.scrollTop = was + s.speed;
    if (sc.scrollTop === was) return void (s.raf = 0);
    retarget();
    // oxlint-disable-next-line react/immutability -- mutates a value held for the component's lifetime on purpose, as in the Folio source
    s.raf = requestAnimationFrame(tick);
  // oxlint-disable-next-line react/memo-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [retarget]);

  const edgeScroll = useCallback((s: Gesture) => {
    const sc = live.current.scroller();
    if (!sc) return;
    const r = sc.getBoundingClientRect();
    const v = s.y < r.top + EDGE_PX ? s.y - r.top - EDGE_PX : s.y > r.bottom - EDGE_PX ? s.y - r.bottom + EDGE_PX : 0;
    s.speed = Math.max(-MAX_SPEED, Math.min(MAX_SPEED, (v / EDGE_PX) * MAX_SPEED));
    if (s.speed && !s.raf && r.height > 0) s.raf = requestAnimationFrame(tick);
  }, [tick]);

  const end = useRef<(drop: boolean) => void>(() => {});
  const handlers = useRef<Handlers | null>(null);

  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  end.current = (dropIt: boolean) => {
    const s = g.current;
    g.current = null;
    if (handlers.current) detach(handlers.current);
    if (!s) return;
    clearTimeout(s.timer);
    cancelAnimationFrame(s.raf);
    document.documentElement.classList.remove("pt-dragging");
    if (!s.started) return;
    setDrag(null);
    swallow.current = true;
    setTimeout(() => (swallow.current = false), 0);
    if (dropIt && s.drop) live.current.onDrop(s.id, s.drop);
  };

  handlers.current ??= {
    move: (e) => {
      const s = g.current;
      if (!s) return;
      s.x = e.clientX;
      s.y = e.clientY;
      if (!s.started && Math.hypot(s.x - s.x0, s.y - s.y0) < START_PX) return;
      if (!s.started) start(s);
      placeGhost();
      retarget();
      edgeScroll(s);
    },
    up: () => end.current(true),
    cancel: () => end.current(false),
    key: (e) => {
      if (e.key !== "Escape" || !g.current) return;
      e.preventDefault();
      e.stopPropagation();
      end.current(false);
    },
  };

  function start(s: Gesture) {
    s.started = true;
    document.documentElement.classList.add("pt-dragging");
    live.current.onStart(s.id);
    setDrag({ id: s.id, drop: null });
  }

  const onPointerDown = useCallback((id: string, e: ReactPointerEvent) => {
    if (!live.current.enabled || !isPlain(e) || g.current) return;
    g.current = { id, x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, started: false, drop: null, opening: null, speed: 0, raf: 0 };
    attach(handlers.current!);
  }, []);

  /** The click that ends a drag is not a click on the row. */
  const consumeClick = useCallback(() => swallow.current, []);

  useLayoutEffect(placeGhost, [drag?.id, placeGhost]);
  useEffect(() => () => end.current(false), []);
  return { drag, ghost, onPointerDown, consumeClick };
}

function attach(h: Handlers) {
  addEventListener("pointermove", h.move);
  addEventListener("pointerup", h.up);
  addEventListener("pointercancel", h.cancel);
  addEventListener("keydown", h.key, true);
}

function detach(h: Handlers) {
  removeEventListener("pointermove", h.move);
  removeEventListener("pointerup", h.up);
  removeEventListener("pointercancel", h.cancel);
  removeEventListener("keydown", h.key, true);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
