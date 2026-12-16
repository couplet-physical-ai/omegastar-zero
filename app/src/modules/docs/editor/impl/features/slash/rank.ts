// Slash menu search: fuzzy over label, aliases and keywords; ties go to recent picks, then catalogue order.
import { bestScore, fuzzyScore } from "../../../ui/fuzzy";

export interface Rankable {
  id: string;
  label: string;
  aliases?: readonly string[];
  keywords?: readonly string[];
}

/** Label beats an equally good alias, which beats an equally good keyword. */
const ALIAS_PENALTY = 0.5;
const KEYWORD_PENALTY = 2;
/** A subsequence with more than ~7 gaps is noise ("men" must not find "Mention a person in a canvas"). */
export const MIN_SCORE = 33;
/** Aliases and keywords count only from a word start ("men" must not find "document"); labels also allow typos. */
export const WORD_START = 70;

const compact = (s: string) => s.replace(/\s+/g, "");
const wordMatch = (query: string, texts: readonly string[] = []) => {
  const s = bestScore(query, [...texts]);
  return s >= WORD_START ? s : 0;
};

/** How well the query names the item (label or alias), keywords left out. */
export function nameScore(query: string, it: Rankable): number {
  const label = Math.max(fuzzyScore(query, it.label), fuzzyScore(compact(query), compact(it.label)));
  return Math.max(label, wordMatch(query, it.aliases) - ALIAS_PENALTY);
}

export function scoreItem(query: string, it: Rankable): number {
  return Math.max(nameScore(query, it), wordMatch(query, it.keywords) - KEYWORD_PENALTY);
}

/** Matching items, best first; equal scores keep recent picks first, then the input order. */
export function rank<T extends Rankable>(query: string, items: readonly T[], recent: readonly string[]): T[] {
  const age = (id: string) => {
    const i = recent.indexOf(id);
    return i < 0 ? recent.length : i;
  };
  return items
    .map((item, i) => ({ item, i, s: scoreItem(query, item), r: age(item.id) }))
    .filter((x) => x.s >= MIN_SCORE)
    .toSorted((a, b) => b.s - a.s || a.r - b.r || a.i - b.i)
    .map((x) => x.item);
}

/** The recent picks that are still offered here, most recent first. */
export function recentItems<T extends Rankable>(items: readonly T[], recent: readonly string[]): T[] {
  const byId = new Map(items.map((it) => [it.id, it]));
  return recent.map((id) => byId.get(id)).filter((it): it is T => !!it);
}

export const RECENT_KEY = "omz.docs.slash-recent.v1";
export const RECENT_MAX = 6;

export interface RecentStore {
  get(): string[];
  push(id: string): void;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function parse(raw: string | null): string[] {
  try {
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

/** Last picks in localStorage (shared by every editor in the app); private mode or a full quota just forgets. */
export function recentStore(store: Storage | null = storage()): RecentStore {
  return {
    get: () => parse(store?.getItem(RECENT_KEY) ?? null),
    push(id) {
      const next = [id, ...parse(store?.getItem(RECENT_KEY) ?? null).filter((x) => x !== id)].slice(0, RECENT_MAX);
      try {
        store?.setItem(RECENT_KEY, JSON.stringify(next));
      } catch {
        /* quota or private mode: recents are a nicety */
      }
    },
  };
}
