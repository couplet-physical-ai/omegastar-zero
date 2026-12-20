// A page's live document. The room protocol (sync, presence, Saved, reconnect, close codes) is every room's
// and lives in src/live/provider.ts. What is Docs' own is the page's fragment and the words for how a room ends.

import type * as Y from "yjs";

export * from "../../../live/provider";
export { GONE_ASKED_404, LEVEL_CHANGED, TERMINAL } from "./liveCodes";

export const FRAGMENT = "default";

/** Whether the page's fragment holds anything (a restored local copy, or a synced room). */
export const hasContent = (doc: Y.Doc) => doc.getXmlFragment(FRAGMENT).length > 0;
