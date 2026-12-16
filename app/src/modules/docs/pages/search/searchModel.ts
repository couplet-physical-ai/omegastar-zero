// docs.search's state: the tab params (q, ds, label, author, after, in) to an API query, the searches you ran last
// (this machine, last 8), and highlight ranges to text runs.

import type { SearchQuery } from "../../data/types";
import { docsOwner } from "../../host/docsHost";

export type Updated = "" | "7d" | "30d" | "1y";
export type Where = "" | "title" | "body";

export interface SearchParams {
  q: string;
  ds: string;
  label: string;
  /** The author's person id (API.md §12; an older link's email still works); `by` is their name, for the field only. */
  author: string;
  by: string;
  after: Updated;
  in: Where;
}

const UPDATED: Record<Exclude<Updated, "">, number> = { "7d": 7, "30d": 30, "1y": 365 };
const isUpdated = (v: string | undefined): v is Updated => v === "" || (!!v && Object.hasOwn(UPDATED, v));
const isWhere = (v: string | undefined): v is Where => v === "" || v === "title" || v === "body";

export function readParams(p: Record<string, string> | undefined): SearchParams {
  const x = p ?? {};
  return { q: x.q ?? "", ds: x.ds ?? "", label: x.label ?? "", author: x.author ?? "", by: x.by ?? "", after: isUpdated(x.after) ? x.after : "", in: isWhere(x.in) ? x.in : "" };
}

/** Filters other than the words and the space (what "Clear filters" clears). */
export const hasFilters = (p: SearchParams) => !!(p.label || p.author || p.after || p.in);

/** The start of the UTC day `days` ago: stable all day, so the query (and its cache key) is too. */
export function since(after: Updated, today: Date = new Date()): string | undefined {
  if (!after) return undefined;
  const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - UPDATED[after]);
  return d.toISOString();
}

export function toQuery(p: SearchParams, today?: Date): SearchQuery | null {
  const q = p.q.trim();
  if (!q) return null;
  return {
    q,
    ...(p.ds ? { space: p.ds } : {}),
    ...(p.label ? { label: p.label } : {}),
    ...(p.author ? { author: p.author } : {}),
    ...(p.after ? { updated_after: since(p.after, today) } : {}),
    ...(p.in ? { in: p.in } : {}),
  };
}

// ---------- recent searches ----------

/** Per person (the platform's signed-in id): another person on this computer never sees them; none before sign-in. */
const KEY = "omega-star.docs.searches.v2.";
/** v1 kept them for whoever used the computer: it can't say whose they were, so it goes. */
const SHARED_V1 = "omega-star.docs.searches.v1";
const KEEP = 8;

const keyOf = (person: string | null) => (person ? KEY + encodeURIComponent(person) : null);

function storage(): Storage | null {
  try {
    localStorage.removeItem(SHARED_V1);
    return localStorage;
  } catch {
    return null;
  }
}

export function recentSearches(person: string | null = docsOwner()): string[] {
  const k = keyOf(person);
  if (!k) return [];
  try {
    const v = JSON.parse(storage()?.getItem(k) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, KEEP) : [];
  } catch {
    return [];
  }
}

export function rememberSearch(q: string, person: string | null = docsOwner()): string[] {
  const w = q.trim();
  const k = keyOf(person);
  if (!w || !k) return recentSearches(person);
  const next = [w, ...recentSearches(person).filter((x) => x.toLowerCase() !== w.toLowerCase())].slice(0, KEEP);
  try {
    storage()?.setItem(k, JSON.stringify(next));
  } catch {
    /* storage off: nothing kept */
  }
  return next;
}

export function forgetSearches(person: string | null = docsOwner()) {
  const k = keyOf(person);
  try {
    if (k) storage()?.removeItem(k);
  } catch {
    /* nothing kept */
  }
}

// ---------- highlights ----------

/** `text` cut at the highlight ranges ([start, end) in characters, as the server counts them). */
export function runs(text: string, ranges: readonly (readonly [number, number])[]): { text: string; hit: boolean }[] {
  const chars = Array.from(text);
  // oxlint-disable-next-line unicorn/no-new-array -- a sized array, as in the Folio source
  const on = new Array<boolean>(chars.length).fill(false);
  for (const [a, b] of ranges) for (let i = Math.max(0, a); i < Math.min(b, chars.length); i++) on[i] = true;
  const out: { text: string; hit: boolean }[] = [];
  chars.forEach((c, i) => {
    const last = out[out.length - 1];
    if (last && last.hit === on[i]) last.text += c;
    else out.push({ text: c, hit: !!on[i] });
  });
  return out;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
