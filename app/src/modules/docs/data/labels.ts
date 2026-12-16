// GET /labels examines a bounded amount of work per request (API.md §10): a page can come back short or even empty
// and still carry next_cursor. Only a missing next_cursor ends the list; an empty page never means "no labels".

import { asConnectError } from "../host/connect";
import { docs } from "./store";
import type { Label, ListOut } from "./types";

export interface LabelsSoFar {
  items: Label[];
  /** Set while the server may hold more (offer "show more"); null once the list has ended. */
  cursor: string | null;
}

type Fetch = (q: string, cursor: string | null) => Promise<ListOut<Label>>;
const fromServer: Fetch = (q, cursor) => docs().labels(q, cursor ?? undefined);

/** Consecutive empty pages one interaction follows before it stops and offers "show more". */
export const MAX_EMPTY = 3;
const MAX_PAGES = 8;

/** A cursor the server no longer takes (expired, another caller's, another `q`: 400 docs_cursor_stale). */
const isStale = (e: unknown) => asConnectError(e).code === "docs_cursor_stale";

/** One page; a stale cursor quietly starts over from the first page (access changing mid-list is the usual cause). */
async function page(get: Fetch, q: string, cursor: string | null): Promise<ListOut<Label> & { restarted?: boolean }> {
  try {
    return await get(q, cursor);
  } catch (e) {
    if (!cursor || !isStale(e)) throw e;
    return { ...(await get(q, null)), restarted: true };
  }
}

/** Pages from `from` until `want` labels, the end, MAX_EMPTY empty pages in a row, or MAX_PAGES pages. Callers
 *  appending to what they show drop names they already have (a restart sends the first page again). */
export async function gatherLabels(q: string, want: number, from: string | null = null, get: Fetch = fromServer): Promise<LabelsSoFar> {
  const items: Label[] = [];
  let cursor = from;
  let empty = 0;
  for (let n = 0; n < MAX_PAGES && (n === 0 || cursor) && items.length < want && empty < MAX_EMPTY; n++) {
    const r = await page(get, q, cursor);
    if (r.restarted) items.length = 0;
    items.push(...r.items);
    empty = r.items.length ? 0 : empty + 1;
    cursor = r.next_cursor ?? null;
  }
  return { items, cursor };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
