// Only the rows the sidebar's scroll column shows (plus overscan) are in the DOM, so 10,000 pages scroll like 30.
// Rows sit at index × --pt-row-h (read from a probe); one optional gap (an inline notice) pushes later rows down.

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

export interface Gap {
  /** The row index the gap sits before. */
  at: number;
  h: number;
}

export const FALLBACK_ROW = 32;
const OVERSCAN = 8;

export const rowTop = (i: number, rowH: number, gap: Gap | null) => i * rowH + (gap && i >= gap.at ? gap.h : 0);

/** The row at `y` px from the top of the rows (inside the gap: the row after it). */
export function indexAt(y: number, rowH: number, gap: Gap | null): number {
  if (!gap || y < gap.at * rowH) return Math.floor(y / rowH);
  if (y < gap.at * rowH + gap.h) return gap.at;
  return Math.floor((y - gap.h) / rowH);
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export interface VirtualOptions {
  root: RefObject<HTMLElement | null>;
  body: RefObject<HTMLElement | null>;
  probe: RefObject<HTMLElement | null>;
  /** What scrolls: default the closest .side-scroll (one scrollbar for the column), else the tree itself. */
  scroller?: HTMLElement | null;
  count: number;
  gap: Gap | null;
  /** A fixed viewport height where there is no layout (tests). */
  viewportHeight?: number;
}

export interface Geometry {
  rowH: number;
  /** The viewport's height and how far the rows' top is above its top edge. */
  vh: number;
  from: number;
}

export function useVirtual(o: VirtualOptions) {
  const sc = useRef<HTMLElement | null>(null);
  const live = useRef(o);
  // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
  live.current = o;
  const [own, setOwn] = useState(false);
  const [win, setWin] = useState({ first: 0, last: 0, rowH: FALLBACK_ROW });

  const geometry = useCallback((): Geometry | null => {
    const s = sc.current;
    const b = live.current.body.current;
    if (!s || !b) return null;
    const rowH = live.current.probe.current?.getBoundingClientRect().height || FALLBACK_ROW;
    const vh = s.clientHeight || live.current.viewportHeight || 600;
    return { rowH, vh, from: s.getBoundingClientRect().top - b.getBoundingClientRect().top };
  }, []);

  const compute = useCallback(() => {
    const g = geometry();
    if (!g) return;
    const { count, gap } = live.current;
    const first = clamp(indexAt(g.from, g.rowH, gap) - OVERSCAN, 0, count);
    const last = clamp(indexAt(g.from + g.vh, g.rowH, gap) + 1 + OVERSCAN, 0, count);
    setWin((w) => (w.first === first && w.last === last && w.rowH === g.rowH ? w : { first, last, rowH: g.rowH }));
  }, [geometry]);

  // The tree's own element changes when it goes from empty to rows: look again then.
  const some = o.count > 0;
  useLayoutEffect(() => {
    const found = o.scroller ?? o.root.current?.parentElement?.closest<HTMLElement>(".side-scroll") ?? null;
    sc.current = found ?? o.root.current;
    // oxlint-disable-next-line react/set-state-in-effect -- resets local state when its input changes, as in the Folio source
    setOwn(!found);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  }, [o.scroller, o.root, some]);

  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- dependencies chosen on purpose, as in the Folio source
  useEffect(() => watch(sc.current, live.current.probe.current, compute), [own, o.scroller, compute, some]);
  useLayoutEffect(compute, [compute, o.count, o.gap?.at, o.gap?.h, own]);

  /** Scroll row `i` into view (centred when asked) and redraw the window at once, so it can take focus. */
  const reveal = useCallback(
    (i: number, how: "nearest" | "center" = "nearest") => {
      const s = sc.current;
      const g = geometry();
      if (!s || !g) return;
      const y = rowTop(i, g.rowH, live.current.gap);
      if (y >= g.from && y + g.rowH <= g.from + g.vh) return;
      const base = s.scrollTop - g.from;
      const top = how === "center" ? y - (g.vh - g.rowH) / 2 : y < g.from ? y - 4 : y + g.rowH - g.vh + 4;
      s.scrollTop = Math.max(0, base + top);
      compute();
    },
    [geometry, compute],
  );

  const scroller = useCallback(() => sc.current, []);
  return { ...win, own, reveal, scroller, geometry };
}

/** Redraw on scroll and whenever the column, the row height or anything above the tree changes size. */
function watch(s: HTMLElement | null, probe: HTMLElement | null, on: () => void): () => void {
  if (!s) return () => {};
  s.addEventListener("scroll", on, { passive: true });
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(on) : null;
  if (ro) {
    ro.observe(s);
    if (probe) ro.observe(probe);
    for (const c of Array.from(s.children)) ro.observe(c);
  } else addEventListener("resize", on);
  return () => {
    s.removeEventListener("scroll", on);
    ro?.disconnect();
    removeEventListener("resize", on);
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
