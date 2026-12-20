// The live room as pptx-react-viewer wants it: a host-owned Yjs session (`collaboration.externalSession`). The frame
// owns the doc, the awareness and the connection. The viewer's own Yjs binding writes the slides into the doc
// (the seeder fills an empty room from the file) and adopts the room's slides everywhere else.
import type { ExternalCollaborationSession, ExternalCollaborationSnapshot } from "ooxml-ui/pptx";
import type { Awareness } from "y-protocols/awareness";
import type * as Y from "yjs";

/** Where the viewer's binding keeps the slides (`YDOC_SLIDES_KEY` in ooxml-core's collaboration-sync). */
export const SLIDES_KEY = "pptx:slides";

/** The frame hands the doc over already synced, and keeps it synced (Yjs carries offline edits on its own). */
const READY: ExternalCollaborationSnapshot = { status: "connected", synced: true };

export function hostSession(doc: Y.Doc, awareness: Awareness): ExternalCollaborationSession {
  return {
    doc,
    awareness: awareness as unknown as ExternalCollaborationSession["awareness"],
    getSnapshot: () => READY,
    subscribe: () => () => undefined,
  };
}

/** Whether the room holds a deck. */
export function roomHasSlides(doc: Y.Doc): boolean {
  return doc.getArray(SLIDES_KEY).length > 0;
}

/** Calls `then` once the room holds slides (now, or when they arrive); answers a function that stops waiting. */
export function whenRoomHasSlides(doc: Y.Doc, then: () => void): () => void {
  const slides = doc.getArray(SLIDES_KEY);
  if (slides.length > 0) {
    then();
    return () => undefined;
  }
  let watching = true;
  const stop = () => {
    if (!watching) return;
    watching = false;
    slides.unobserve(watch);
  };
  const watch = () => {
    if (slides.length === 0) return;
    stop();
    then();
  };
  slides.observe(watch);
  return stop;
}

/** The local person as the frame set them in awareness. */
export function localUser(awareness: Awareness): { name: string; color?: string } {
  const user = (awareness.getLocalState() as { user?: { name?: unknown; color?: unknown } } | null)?.user;
  return {
    name: typeof user?.name === "string" && user.name ? user.name : "Guest",
    color: typeof user?.color === "string" ? user.color : undefined,
  };
}
