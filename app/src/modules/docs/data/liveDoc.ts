// The open pages' live documents, one per page per window: the Y.Doc, its disk copy and its room. The lifecycle
// (grace on release, holding a room until its changes are saved, disk copies and their records) is every room's,
// in src/live/rooms.ts. What is Docs' own is a page's content (its fragment) and the text of edits kept for Copy.

import { createLiveRooms } from "../../../live/rooms";
import { hasContent } from "./live";
import { onDocsPersonReplaced } from "./person";
import { unsentChanges } from "../editor/unsent";
import { REPLACED_WORDS } from "./liveCodes";

export { RECORD_MS, RELEASE_GRACE_MS, type AcquireOptions, type KeptText, type LiveDoc } from "../../../live/rooms";

const pages = createLiveRooms({
  hasContent,
  keptText: (doc, sv) => {
    const u = unsentChanges(doc, { stateVector: sv });
    return u.unsent && u.text ? { count: Math.max(1, u.blocks), text: u.text } : null;
  },
  replacedWhy: REPLACED_WORDS,
});

export const acquireLiveDoc = pages.acquire;
/** Hears about a page that was left with changes the server never confirmed (its room closed after BOUND_MS). */
export const onGaveUp = pages.onGaveUp;
/** Let a page's doc go now, whoever still holds it (access removed: nothing of it stays in memory). */
export const dropLiveDoc = pages.drop;
/** Every open room tries again now (the network came back). */
export const nudgeLiveDocs = pages.nudge;
/** Close every room and drop every doc (sign-out, tests). */
export const releaseAllLiveDocs = pages.releaseAll;
export const liveDocCount = pages.count;
/** The open page's document, if this tab holds one (its state vector asks the server only for what it lacks). */
export const heldDoc = pages.heldDoc;

// Another person signed in, or the computer signed out: the last person's docs leave this tab's memory.
onDocsPersonReplaced(() => releaseAllLiveDocs());
