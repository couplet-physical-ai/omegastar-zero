// How a page's room can end, in words: light enough for the page's first paint (no Yjs here). The numbers are every
// room's (src/live/codes.ts); the words are Docs'.

import { NO_GREETING, NOT_FOUND, NO_ACCESS, SIGNED_OUT } from "../../../live/codes";

export { BUSY_RETRY_MS, INVALID_UPDATE, LEVEL_CHANGED, NO_GREETING, PAGE_FULL, REFUSED_RETRY_MS, REFUSED_UPDATE, REPLACED, TOO_MANY, UPDATE_REFUSED } from "../../../live/codes";

/** Close codes after which the room stays shut and read-only (CONTRACT §6; the desktop relay maps a refused upgrade
 *  to 4000+HTTP): 4401 until a new sign-in (retry()), 4403 and 4404 for good. */
export const TERMINAL: ReadonlyMap<number, string> = new Map([
  [SIGNED_OUT, "Your sign-in ended. Sign in again to keep editing."],
  [NO_ACCESS, "You no longer have access to this page."],
  [NOT_FOUND, "This page was moved to the trash or deleted."],
  [NO_GREETING, "This page's server didn't say which document it holds, so nothing kept on this computer was sent. Copy them, then reload the page."],
]);
/** A refused socket whose page answers 404: the server says that for "no access" too (no existence leak). */
export const GONE_ASKED_404 = "This page isn't available to you any more: it was deleted or your access was removed.";
const REFUSED_WORDS: Readonly<Record<string, string>> = {
  room_too_deep: "Omega Star couldn't store them because they nest content deeper than a page allows.",
  docs_table_too_large: "Omega Star couldn't store them because they hold a table larger than a page allows.",
  docs_page_full: "Omega Star couldn't store them because the page is full.",
  room_update_unsupported: "Omega Star couldn't store them because they hold content a page can't keep.",
  "invalid message": "Omega Star couldn't store them because they didn't reach the server intact.",
};
/** Why a refused update can't be kept, then what to do (Object.hasOwn: the reason is the server's string). */
export const refusedWords = (reason: string) =>
  `${Object.hasOwn(REFUSED_WORDS, reason) ? REFUSED_WORDS[reason] : REFUSED_WORDS.room_update_unsupported} ${reason === "docs_page_full" ? FULL_TAIL : "Copy them, then reload the page."}`;
const FULL_TAIL = "Copy them, reload the page, then remove something to make room or put them on another page.";

const mb = (n: number) => Math.round(n / 1_048_576);

/** The room's warning past 75 % of the page limit (type 103): how full, in the person's words. */
export function fullWords(bytes: number, limit: number): string {
  const pct = Math.min(100, Math.floor((bytes / limit) * 100));
  return `This page is ${pct}% full (${mb(bytes)} of ${mb(limit)} MB). Put big tables and images on their own pages to keep it editable.`;
}
export const REPLACED_WORDS = "This page's document was replaced since this computer kept them, so they weren't added to it.";
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
