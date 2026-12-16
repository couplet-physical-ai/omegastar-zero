// The page's live layer (Yjs, the room, the disk copy, the live static view) loads after the page paints, in its
// own chunk: a viewer's first paint never waits for it. DocBody starts it; others use it once it is in.

export type LiveLayer = typeof import("./liveLayerImpl");

let mod: LiveLayer | null = null;
let loading: Promise<LiveLayer> | null = null;
const waiting: ((m: LiveLayer) => void)[] = [];

/** The layer if it is in (nothing of a page is held before that). */
export const liveLayer = (): LiveLayer | null => mod;

export function loadLiveLayer(): Promise<LiveLayer> {
  loading ??= import("./liveLayerImpl").then((m) => {
    mod = m;
    waiting.splice(0).forEach((fn) => fn(m));
    return m;
  });
  return loading;
}

/** Runs `fn` once the layer is in (now, if it is); never loads it. */
export function withLiveLayer(fn: (m: LiveLayer) => void) {
  if (mod) fn(mod);
  else waiting.push(fn);
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
