import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

/** Row start offsets and total height from measured heights, estimating the rest. */
export function layout(keys: readonly string[], heights: ReadonlyMap<string, number>, estimate: (i: number) => number) {
  const starts: number[] = [];
  let y = 0;
  for (let i = 0; i < keys.length; i += 1) {
    starts.push(y);
    y += heights.get(keys[i] ?? "") ?? estimate(i);
  }
  return { starts, total: y };
}

/** First index whose row ends below `y` (binary search over starts). */
export function indexAt(starts: readonly number[], total: number, y: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  if (hi < 0) return 0;
  if (y >= total) return hi;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((starts[mid] ?? 0) <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Rows to render for a viewport, padded by `overscan` pixels on each side. */
export function visibleRange(starts: readonly number[], total: number, top: number, height: number, overscan: number): [number, number] {
  if (starts.length === 0) return [0, -1];
  return [indexAt(starts, total, Math.max(0, top - overscan)), indexAt(starts, total, top + height + overscan)];
}

interface Options {
  keys: readonly string[];
  estimate: (i: number) => number;
  scrollRef: RefObject<HTMLDivElement | null>;
  overscan?: number;
}

/**
 * Windowed rendering for a list of variable-height rows. Rows report their size through `measure`;
 * when a row above the viewport changes height the scroll position moves with it, so reading stays put.
 */
export function useVirtualRows({ keys, estimate, scrollRef, overscan = 800 }: Options) {
  const [heights, setHeights] = useState<Map<string, number>>(() => new Map());
  const [viewport, setViewport] = useState({ top: 0, height: 800 });
  const { starts, total } = useMemo(() => layout(keys, heights, estimate), [keys, heights, estimate]);
  const latest = useRef({ keys, starts, heights });
  useLayoutEffect(() => {
    latest.current = { keys, starts, heights };
  });

  const observer = useRef<ResizeObserver | null>(null);
  useEffect(() => () => observer.current?.disconnect(), []);

  const measure = useCallback(
    (el: HTMLElement | null) => {
      if (!el || typeof ResizeObserver === "undefined") return;
      observer.current ??= new ResizeObserver((entries) => {
        const { keys: k, starts: s, heights: h } = latest.current;
        const scroller = scrollRef.current;
        let next: Map<string, number> | null = null;
        let shift = 0;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const key = target.dataset.key;
          if (!key) continue;
          const height = Math.round(target.getBoundingClientRect().height);
          // A list inside a hidden pane (a phone's conversation behind its list) measures 0: keep the estimate.
          if (height === 0) continue;
          const old = h.get(key);
          if (old === height) continue;
          next ??= new Map(h);
          next.set(key, height);
          const start = s[k.indexOf(key)];
          if (scroller && start !== undefined && start < scroller.scrollTop) shift += height - (old ?? height);
        }
        if (!next) return;
        if (scroller && shift) scroller.scrollTop += shift;
        latest.current = { ...latest.current, heights: next };
        setHeights(next);
      });
      const ro = observer.current;
      ro.observe(el);
      return () => ro.unobserve(el);
    },
    [scrollRef],
  );

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el) setViewport({ top: el.scrollTop, height: el.clientHeight });
  }, [scrollRef]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    setViewport({ top: el.scrollTop, height: el.clientHeight });
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setViewport({ top: el.scrollTop, height: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [scrollRef]);

  const [first, last] = visibleRange(starts, total, viewport.top, viewport.height, overscan);
  const [seenFirst, seenLast] = visibleRange(starts, total, viewport.top, viewport.height, 0);
  return { starts, total, first, last, seenFirst, seenLast, measure, onScroll };
}
