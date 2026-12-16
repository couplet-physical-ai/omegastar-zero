// Which tab of the page's right rail is open: closed by default, then whatever this person last left it on (each
// page opens with it, across restarts). Per person, so a shared computer doesn't carry one person's rail to another.
// Each page keeps its own state, so closing it in one split pane leaves the other alone.

import { useEffect, useMemo, useRef, useState } from "react";

export type RailTab = "outline" | "comments" | "history" | "info";
export const RAIL_TABS: readonly RailTab[] = ["outline", "comments", "history", "info"];

/** Sets the tab and remembers it; `forPage` sets it for this page only (a drawer that shouldn't reopen itself). */
export type RailSetter = ((t: RailTab | null) => void) & { forPage?(t: RailTab | null): void };

const KEY = "omega-star.docs.rail.v1";
const keyOf = (person: string | null) => `${KEY}.${person || "anyone"}`;
const isTab = (v: unknown): v is RailTab => typeof v === "string" && (RAIL_TABS as readonly string[]).includes(v);

const memory = new Map<string, RailTab | null>();

/** What this person last left the rail on. */
export function rememberedRail(person: string | null): RailTab | null {
  const k = keyOf(person);
  if (memory.has(k)) return memory.get(k)!;
  let v: RailTab | null = null;
  try {
    const raw = localStorage.getItem(k);
    v = isTab(raw) ? raw : null;
  } catch {
    v = null;
  }
  memory.set(k, v);
  return v;
}

function remember(person: string | null, tab: RailTab | null) {
  const k = keyOf(person);
  memory.set(k, tab);
  try {
    if (tab) localStorage.setItem(k, tab);
    else localStorage.removeItem(k);
  } catch {
    /* memory only */
  }
}

/** [open tab or null, set it]: starts from what `me.id` last left it on. */
export function useRailState(person: string | null | undefined): [RailTab | null, RailSetter] {
  const p = person ?? null;
  const [tab, setTab] = useState<RailTab | null>(() => rememberedRail(p));
  const touched = useRef(false);
  // The person often arrives after the page (from /me): start from their memory if nothing was clicked yet.
  useEffect(() => {
    if (!touched.current) setTab(rememberedRail(p));
  }, [p]);
  const set = useMemo<RailSetter>(() => {
    const fn = (t: RailTab | null) => {
      touched.current = true;
      setTab(t);
      remember(p, t);
    };
    // oxlint-disable-next-line react/refs -- a latest-value ref read or written during render on purpose, as in the Folio source
    return Object.assign(fn, { forPage: (t: RailTab | null) => ((touched.current = true), setTab(t)) });
  }, [p]);
  return [tab, set];
}

/** Tests: forget what was remembered. */
export function resetRailState() {
  memory.clear();
}

/** The rail's element id, for the toggles' aria-controls. */
export const railId = (pageId: string) => `dx-rail-${pageId}`;
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
