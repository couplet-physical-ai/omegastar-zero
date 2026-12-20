// Pages to mention, found by the docs module.
// Docs owns who may read a page, so it registers the page search with `register` when the server starts.
// `mentions.search` asks it for the kind `doc`, after people, and only when the caller may read docs.
// With nothing registered (docs not loaded), the search answers no pages.

import type { Actor, AppState } from "../../core/index.ts";

/** What the page search is asked; mentions builds it the same way as the people search. */
export interface PageQuery {
  /**
   * One `ILIKE` pattern per word of the caller's query, `%<word>%`, lower case with `\`, `%` and `_` escaped.
   * Every pattern must match the page title. No words asks for every page.
   */
  words: readonly string[];
  /**
   * The whole query as a `LIKE` prefix pattern, `<words>%`, lower case and escaped like `words`.
   * Titles whose lower case starts with it come first.
   */
  prefix: string;
  /** The most pages to answer: the SQL `LIMIT`. */
  take: number;
  /** How many pages to skip, best first: the SQL `OFFSET`, exact up to `i64::MAX`. */
  offset: bigint;
}

/** One page to mention; mentions adds the kind `doc`, the url `/docs/pages/<id>` and the markup. */
export interface PageHit {
  /** The page id. */
  id: string;
  /** The page title. */
  label: string;
  /** The name of the space the page is in. */
  detail: string;
}

/**
 * Finds the pages `actor` may read for `query`.
 *
 * Mentions calls it only when the docs module is enabled and the caller holds a docs permission.
 * Those are `docs:read`, `docs:write` and `docs:admin`.
 * The provider still decides each page by docs' own read rule. It must:
 * - answer only pages the actor may read under docs' rule, and `[]` for anyone docs would refuse;
 * - keep a page only when every pattern in `query.words` matches its title (`title ILIKE w`);
 * - leave out trashed pages and pages in deleted spaces;
 * - order by `lower(title) LIKE prefix DESC, updated_at DESC, id`;
 * - answer `LIMIT take OFFSET offset` of that order;
 * - give each hit the page id as `id`, the title as `label` and the space name as `detail`.
 *
 * A rejection leaves pages out of the answer, so people and the other kinds still come back.
 */
export type PageSearch = (state: AppState, actor: Actor, query: PageQuery) => Promise<PageHit[]>;

let SEARCH: PageSearch | undefined;

/**
 * Makes `search` the page search; a later registration replaces an earlier one. `undefined` leaves none.
 * Returns a function that puts back the search registered before, if this one is still the current one.
 */
export function register(search: PageSearch | undefined): () => void {
  const before = SEARCH;
  SEARCH = search;
  return () => {
    if (SEARCH === search) SEARCH = before;
  };
}

/** The page search last registered, if any. */
export function registered(): PageSearch | undefined {
  return SEARCH;
}
