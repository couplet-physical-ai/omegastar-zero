// Pages to mention, found by the modules that own pages.
// Docs owns who may read a page, so it registers its page search with `register` when the server starts; another
// module may register its own next to it. `mentions.search` asks them for the kind `doc`, after people, and only
// when the caller may read docs. With nothing registered (docs not loaded), the search answers no pages.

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

/** The page searches of one server, in the order they were registered. */
class Providers {
  readonly list: PageSearch[] = [];
}

const PROVIDERS = Symbol("omz_mentions::pages");

function providersOf(state: AppState): Providers {
  return state.extension(PROVIDERS, () => new Providers());
}

/**
 * Adds `search` to the page searches of `state`, after the ones registered before it.
 * Their pages come in that order: all of the first search's pages, then the next one's.
 * Returns a function that takes `search` out again.
 */
export function register(state: AppState, search: PageSearch): () => void {
  const { list } = providersOf(state);
  list.push(search);
  return () => {
    const at = list.indexOf(search);
    if (at !== -1) list.splice(at, 1);
  };
}

/** The page searches registered on `state`, in order. */
export function registered(state: AppState): readonly PageSearch[] {
  return providersOf(state).list;
}
