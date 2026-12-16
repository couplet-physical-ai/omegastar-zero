// Comments reach everyone on the page in the room's own tick: a window that changed the page's comments says so in
// its awareness (`comments`, a counter); every other window reads the thread list again, at most once a second.
// While the event stream is live its `comment` event does that read, so the room's word is then not needed.

import { useEffect } from "react";
import type { Awareness } from "y-protocols/awareness";
import { cache, events } from "../../../data/store";
import { commentsKey, onCommentsWritten } from "./model";

type Said = { comments?: { n?: unknown } } | null;
type Change = { added: number[]; updated: number[]; removed: number[] };
const countOf = (s: Said) => (typeof s?.comments?.n === "number" ? s.comments.n : null);

/** One read of the list that sees every change made before it started (a read already in flight may not). */
async function reread(key: string) {
  await cache.entry(key)?.inflight?.catch(() => {});
  cache.invalidate(key);
  await cache.entry(key)?.inflight?.catch(() => {});
}

/** The first call reads at once; calls during that read or the `ms` after it fold into one more read. */
export function coalesced(read: () => Promise<unknown>, ms = 1000) {
  let busy = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = () => {
    busy = true;
    again = false;
    const gap = new Promise((r) => (timer = setTimeout(r, ms)));
    void Promise.all([read().catch(() => {}), gap]).then(() => {
      busy = false;
      if (again) run();
    });
  };
  return { call: () => void (busy ? (again = true) : run()), stop: () => clearTimeout(timer) };
}

/** Whether a peer's counter moved in this change (one joining with a counter says nothing new). */
function heardMove(aw: Awareness, heard: Map<number, number | null>, { added, updated, removed }: Change) {
  let moved = false;
  for (const c of added) heard.set(c, countOf(aw.getStates().get(c) as Said));
  for (const c of removed) heard.delete(c);
  for (const c of updated) {
    if (c === aw.clientID) continue;
    const now = countOf(aw.getStates().get(c) as Said);
    if (now !== null && now !== heard.get(c)) moved = true;
    heard.set(c, now);
  }
  return moved;
}

export function useCommentSignals(pageId: string, aw: Awareness | null) {
  // Say ours: one more each time this window's comment write on this page is stored.
  useEffect(() => {
    if (!aw) return;
    let n = countOf(aw.getLocalState() as Said) ?? 0;
    return onCommentsWritten((id) => id === pageId && aw.setLocalStateField("comments", { n: ++n }));
  }, [pageId, aw]);
  // Hear theirs: a peer's counter moved, so read the list again (coalesced: ten writers are not ten reads each).
  useEffect(() => {
    if (!aw) return;
    const heard = new Map<number, number | null>();
    for (const [c, s] of aw.getStates()) heard.set(c, countOf(s as Said));
    const read = coalesced(() => reread(commentsKey(pageId)));
    const change = (ch: Change) => heardMove(aw, heard, ch) && events.status !== "live" && read.call();
    aw.on("change", change);
    return () => {
      aw.off("change", change);
      read.stop();
    };
  }, [pageId, aw]);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
