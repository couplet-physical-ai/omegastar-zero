// How a live room can end, as numbers: the close codes and retry ladders every room speaks (the Docs room protocol,
// API.md §9 and CONTRACT §6). No words and no Yjs here: each module says what a code means on its own screens.

/** The session ended: shut until a new sign-in (retry()). */
export const SIGNED_OUT = 4401;
/** The person lost access to the room's document: shut for good. */
export const NO_ACCESS = 4403;
/** The room's document was trashed or deleted: shut for good. */
export const NOT_FOUND = 4404;
/** A server that names epochs opened a socket without its greeting: treated as another document. Client-side only. */
export const NO_GREETING = 4498;
/** The room serves another document under this id than the one this window holds (its epoch). Client-side only. */
export const REPLACED = 4499;
/** Close codes after which the room stays shut and read-only (the desktop relay maps a refused upgrade to 4000+HTTP). */
export const TERMINAL_CODES: ReadonlySet<number> = new Set([SIGNED_OUT, NO_ACCESS, NOT_FOUND, NO_GREETING]);
/** The viewer's level changed: refetch it, then rejoin at once. */
export const LEVEL_CHANGED = 4409;
/** Too many sockets on the room (an upgrade answered 429, as the desktop relay passes it). */
export const TOO_MANY = 4429;
/** Waits after a 4429: never at once; a tab closing elsewhere frees a place within a minute. */
export const BUSY_RETRY_MS = [10_000, 20_000, 40_000, 60_000];
/** The room refused an update (1008 with a reason; 1007 unreadable): never stored or relayed, so this doc sends
 *  nothing more. */
export const REFUSED_UPDATE = 1008;
export const INVALID_UPDATE = 1007;
/** Upgrades after repeated refusals: HTTP 429 with this error code (the desktop relay gives 4429 and it as the reason). */
export const UPDATE_REFUSED = "room_update_refused";
/** The server's Retry-After ladder for UPDATE_REFUSED. */
export const REFUSED_RETRY_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
/** The document reached the most a room may store: the update that grew it was refused (not a strike). */
export const PAGE_FULL = 4413;
