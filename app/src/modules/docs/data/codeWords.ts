// Server refusals that need our words wherever they come back (API.md §15): one table, Object.hasOwn so a code can
// never pick up an Object.prototype member. Everything else keeps the caller's fallback.

import { asConnectError } from "../host/connect";

/** Why a page over the server's read limits (Page.cut, 409 docs_page_cut) can't be copied, versioned or templated. */
export const CUT_WHY = "This page is larger than Docs can read whole";

const CODE_WORDS: Readonly<Record<string, string>> = {
  docs_page_cut: `${CUT_WHY}, so that can't be done with it. Nothing was changed.`,
  docs_tree_too_deep: "That would put pages deeper than Docs allows. Choose a place higher up. Nothing was changed.",
  docs_move_cycle: "A page can't go inside one of its own pages.",
  docs_move_widens: "Moving it there would let more people see it, and only an admin of the page can do that. Nothing was changed.",
  docs_copy_widens: "This copy would let more people read it than the original, and only an admin of the page can do that. Nothing was changed.",
  docs_not_author: "Only the person who wrote this can change it.",
  docs_person_required: "This needs a person's sign-in; an agent's key can't do it.",
  // The editor's own words for its cap (docs-editor f07386b1), for a client older than the cap reaching the server's.
  table_too_large: "Tables can have up to 20,000 cells, so nothing was changed.",
  docs_table_too_large: "That table is larger than a page allows, so nothing was changed.",
  docs_page_full: "This page is full, so nothing was changed. Remove something from it, or put this on another page.",
  // 413 of a whole-page write (a restore too): past the server's diff bound or its body limit. A copy says its own.
  docs_too_large: "This page is too large to replace in one write, so nothing was changed. Put this on a new page, or change it in smaller edits.",
  // A write answered 503 db_busy may have landed: never repeated by itself; the page is read again (store.ts).
  db_busy: "Omega Star was too busy to finish that, and it may have gone through. The page now shows what was saved: try again if your change isn't there.",
  // Applied and live, stored a little later (docs-server): never resent; the page is read again.
  // A Docs write never answers it (API.md §15, 18:3xZ): if one does, whether it was saved is unknown; the page is read.
  room_store_slow: "Omega Star couldn't confirm your change was saved. The page now shows what was saved: check it before you try again.",
  db_busy_nothing_done: "Omega Star was too busy, so nothing was changed. Try again in a moment.",
  // Landed; only the audit row is missing (API.md §15): said as saved, never as something to retry.
  docs_write_unaudited: "Your change was saved.",
};

/** Our words for a known refusal code, else null. */
export function codeWords(e: unknown): string | null {
  const code = asConnectError(e).code;
  return Object.hasOwn(CODE_WORDS, code) ? CODE_WORDS[code]! : null;
}

/** Our words for a known code, else the server's message (or `fallback`). */
export const sayError = (e: unknown, fallback: string): string => codeWords(e) ?? (asConnectError(e).message || fallback);

/** 500 docs_write_unaudited: stored all the same, so nothing to send again (no "Try again", no input kept to resend). */
export const savedAnyway = (e: unknown) => asConnectError(e).code === "docs_write_unaudited";

/** A copy's 413 docs_too_large is its page count, never one page too large: said in the copy's own words. */
export const COPY_TOO_LARGE = "That's more pages than one copy can take, so nothing was copied. Copy a page lower down, or copy it without the pages under it and then copy those one by one.";

/** A move refused for widening (403/409 docs_move_widens): whether you may go ahead (page admin) and the count. */
export interface MoveRefusal {
  canWiden: boolean;
  more?: number;
}

export function moveRefusal(e: unknown): MoveRefusal | null {
  const x = asConnectError(e);
  if (x.code !== "docs_move_widens") return null;
  const b = (x.body ?? {}) as { can_widen?: unknown; more?: unknown; error?: { can_widen?: unknown; more?: unknown } };
  const more = b.more ?? b.error?.more;
  return { canWiden: x.status === 409 || (b.can_widen ?? b.error?.can_widen) === true, ...(typeof more === "number" ? { more } : {}) };
}

/** "Moving here lets 3 more people see this page." (no count: "more people"). */
export const movesMore = (more?: number) =>
  `Moving here lets ${more === undefined ? "more people" : more === 1 ? "1 more person" : `${more.toLocaleString("en-US")} more people`} see this page.`;

/** Said to someone who isn't a page admin, with no move offered. */
export const ONLY_ADMIN_MOVES = "Moving it there would let more people see it, so only an admin of the page can move it there. Pick a place whose readers can already see it, or ask an admin of the page.";
