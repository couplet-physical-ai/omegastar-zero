// Pull to refresh on touch screens: pulling the page down from its top sends `omz:refresh` and reads the platform
// layout again. Lists that load with `useLoad` reload on it, and pages can hand back a promise to wait for.

import "./mobile.css";

import { useEffect, useRef, useState } from "react";

import { refreshPlatform } from "../platform/nav";
import { Spinner } from "../ui";

export const REFRESH_EVENT = "omz:refresh";

/** How far the finger must travel, in CSS pixels, before letting go refreshes. */
export const PULL_THRESHOLD = 64;
const MAX_PULL = 96;

export interface RefreshDetail {
  /** Keeps the spinner up until `work` settles. */
  wait(work: Promise<unknown>): void;
}

/** Sends the refresh event and settles once every page that answered has finished. */
export async function requestRefresh(target: EventTarget = window): Promise<void> {
  const work: Promise<unknown>[] = [];
  target.dispatchEvent(new CustomEvent<RefreshDetail>(REFRESH_EVENT, { detail: { wait: (promise) => work.push(promise) } }));
  await Promise.allSettled(work);
}

/**
 * What a pull does: every page that listens reloads (`omz:refresh`), and the platform layout is read again.
 * So plugins and pages added, changed or removed since the window loaded show in the sidebar.
 * Settles once both have.
 */
export async function refreshFromPull(): Promise<void> {
  await Promise.allSettled([requestRefresh(), refreshPlatform()]);
}

/** Runs `onRefresh` on every refresh request while mounted; its promise keeps the spinner up. */
export function useRefresh(onRefresh: () => Promise<unknown> | void): void {
  const latest = useRef(onRefresh);
  useEffect(() => {
    latest.current = onRefresh;
  });
  useEffect(() => {
    const handle = (event: Event) => {
      const result = latest.current();
      if (result instanceof Promise) (event as CustomEvent<RefreshDetail>).detail?.wait(result);
    };
    window.addEventListener(REFRESH_EVENT, handle);
    return () => window.removeEventListener(REFRESH_EVENT, handle);
  }, []);
}

/** The pull distance shown for a finger travel of `dy`: it follows the finger, then resists. */
export function pullDistance(dy: number): number {
  if (dy <= 0) return 0;
  return Math.min(MAX_PULL, dy < PULL_THRESHOLD ? dy : PULL_THRESHOLD + (dy - PULL_THRESHOLD) / 3);
}

/**
 * Put it first inside the scrolling element. It watches touches on its parent and shows the pull
 * and the spinner above the content.
 */
export function PullToRefresh() {
  const anchor = useRef<HTMLDivElement>(null);
  const [pull, setPull] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const scroller = anchor.current?.parentElement;
    if (!scroller) return undefined;
    let start: number | null = null;
    let distance = 0;
    const onStart = (event: TouchEvent) => {
      start = scroller.scrollTop <= 0 && event.touches.length === 1 ? (event.touches[0]?.clientY ?? null) : null;
    };
    const onMove = (event: TouchEvent) => {
      if (start === null) return;
      distance = pullDistance((event.touches[0]?.clientY ?? start) - start);
      setPull(distance);
    };
    const onEnd = () => {
      if (start === null) return;
      start = null;
      const refresh = distance >= PULL_THRESHOLD;
      distance = 0;
      setPull(0);
      if (!refresh) return;
      setBusy(true);
      void refreshFromPull().finally(() => setBusy(false));
    };
    scroller.addEventListener("touchstart", onStart, { passive: true });
    scroller.addEventListener("touchmove", onMove, { passive: true });
    scroller.addEventListener("touchend", onEnd);
    scroller.addEventListener("touchcancel", onEnd);
    return () => {
      scroller.removeEventListener("touchstart", onStart);
      scroller.removeEventListener("touchmove", onMove);
      scroller.removeEventListener("touchend", onEnd);
      scroller.removeEventListener("touchcancel", onEnd);
    };
  }, []);
  const height = busy ? 40 : pull;
  return (
    <div ref={anchor} className="pull" style={{ height }} aria-hidden={!busy}>
      {busy ? <Spinner label="Refreshing" /> : pull > 0 ? <span className={pull >= PULL_THRESHOLD ? "pull__mark pull__mark--ready" : "pull__mark"} /> : null}
    </div>
  );
}
