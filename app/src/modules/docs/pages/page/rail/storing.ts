// A restore the server holds live but hasn't stored yet (202, `stored: false`): "saving" until a content event names
// a stored rev; with no such event within the bound, the stored state is asked for once (GET …/state answers when
// what was applied is stored; content_rev can't tell: a derive that changed nothing keeps it equal).
import { useCallback, useEffect, useState } from "react";
import { paths } from "../../../data/client";
import { cache, docs, events } from "../../../data/store";
import { liveLayer } from "../liveLayer";

/** How long a restore may stay "saving" before the page is read again (tests shorten it). */
export const storing = { boundMs: 30_000 };

type Wait = { rev: number; unsure: boolean };

export function useStoring(pageId: string) {
  const [wait, setWait] = useState<Wait | null>(null);
  const check = useCallback(
    async (rev: number) => {
      // The open document's state vector (the live layer is in when a page is open): only what it lacks comes back.
      const l = liveLayer();
      const doc = l?.heldDoc(pageId);
      const sv = l && doc ? l.toB64(l.encodeStateVector(doc)) : undefined;
      const stored = await docs().pageState(pageId, sv).then(() => true, () => false);
      if (stored) cache.invalidate(paths.page(pageId), paths.versions(pageId));
      setWait(stored ? null : { rev, unsure: true });
    },
    [pageId],
  );
  useEffect(() => {
    if (!wait) return;
    const release = events.use();
    const off = events.on((e) => {
      if (e.type === "page" && e.page_id === pageId && e.op === "content" && typeof e.content_rev === "number") setWait(null);
    });
    const t = wait.unsure ? undefined : setTimeout(() => void check(wait.rev), storing.boundMs);
    return () => (off(), release(), clearTimeout(t));
  }, [wait, pageId, check]);
  return {
    state: wait ? (wait.unsure ? ("unsure" as const) : ("saving" as const)) : null,
    start: (rev: number) => setWait({ rev, unsure: false }),
    check: () => void (wait && check(wait.rev)),
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
