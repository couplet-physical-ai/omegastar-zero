// Which pages are open in a space's tree, kept per space in localStorage so the tree looks the same after a restart.

import { useCallback, useEffect, useRef, useState } from "react";
import { personKey } from "../../../host/docsHost";

/** Per person and space: another person on this computer never learns which pages the last one opened. */
const KEY = "omega-star.docs.tree-open.v2.";
/** v1 was per space only, shared by whoever used the computer: removed on first use. */
const SHARED_V1 = "omega-star.docs.tree-open.v1.";
/** Ids kept per space (the most recently opened win): a big space never fills the quota. */
const LIMIT = 4000;
let swept = false;

/** This person's key for a space (null while nobody is known: nothing read or kept). */
function keyOf(space: string): string | null {
  if (!swept) sweepV1();
  const base = personKey(KEY);
  return base ? `${base}.${space}` : null;
}

function sweepV1() {
  swept = true;
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(SHARED_V1)) localStorage.removeItem(k);
  } catch {
    /* storage off */
  }
}

/** While nobody is known (the offline demo): kept for this run only, so a drawer that closes and opens again keeps its tree. */
const memory = new Map<string, ReadonlySet<string>>();

export function loadExpanded(space: string): Set<string> {
  const k = keyOf(space);
  if (!k) return new Set(memory.get(space) ?? []);
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(k) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

export function saveExpanded(space: string, open: ReadonlySet<string>) {
  const k = keyOf(space);
  if (!k) return void memory.set(space, new Set(open));
  try {
    localStorage.setItem(k, JSON.stringify([...open].slice(-LIMIT)));
  } catch {
    /* memory only */
  }
}

const without = (s: ReadonlySet<string>, id: string) => {
  const next = new Set(s);
  next.delete(id);
  return next;
};

export interface Expanded {
  open: ReadonlySet<string>;
  expand(ids: readonly string[]): void;
  collapse(id: string): void;
  toggle(id: string): void;
}

/** The open set for one space (the tree remounts per space); unchanged calls keep the same set, so nothing redraws. */
export function useExpanded(space: string): Expanded {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => loadExpanded(space));
  const loaded = useRef(open);
  useEffect(() => {
    if (open !== loaded.current) saveExpanded(space, open);
  }, [space, open]);
  const expand = useCallback((ids: readonly string[]) => setOpen((s) => (ids.every((id) => s.has(id)) ? s : new Set([...s, ...ids]))), []);
  const collapse = useCallback((id: string) => setOpen((s) => (s.has(id) ? without(s, id) : s)), []);
  const toggle = useCallback((id: string) => setOpen((s) => (s.has(id) ? without(s, id) : new Set([...s, id]))), []);
  return { open, expand, collapse, toggle };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
