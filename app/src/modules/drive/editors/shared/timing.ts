// User Timing marks of one file's open, so a timing harness can tell the server's time from the client's (read them
// with `performance.getEntriesByType("mark")`). Each phase is marked once per open, with the file's id in `detail`:
// - drive:open, when Drive starts opening the file (with the page's readiness probe at a direct link);
// - drive:item, when the file's own read is back;
// - drive:first-view, when the first view shows;
// - drive:code, when the editor's code is in;
// - drive:bytes, when live/base is back;
// - drive:synced, when the room has synced and the editor may join it;
// - drive:usable, when the editor shows the file and takes input.
// A measure, drive:open-to-usable, spans the whole open. A new open clears the marks of the one before.
export const OPEN_PHASES = ["open", "item", "first-view", "code", "bytes", "synced", "usable"] as const;
export type OpenPhase = (typeof OPEN_PHASES)[number];

const MEASURE = "drive:open-to-usable";

let opening: string | null = null;
let openedAt = 0;
const marked = new Set<OpenPhase>();

/** How long an open the page started ahead keeps its start when the file view opens the same file. */
const AHEAD_MS = 3_000;

const timing = (): Performance | null => (typeof performance !== "undefined" && typeof performance.mark === "function" ? performance : null);

/** Marks `phase` of the open of `itemId`, once; phases of a file that is not the one opening are left out. */
export function markOpen(phase: OpenPhase, itemId: string): void {
  const clock = timing();
  if (!clock) return;
  if (phase === "open") {
    // A direct link starts the open before the file view shows: the second open of it keeps the first one's start.
    if (itemId === opening && marked.size === 1 && clock.now() - openedAt < AHEAD_MS) return;
    for (const one of OPEN_PHASES) clock.clearMarks(`drive:${one}`);
    clock.clearMeasures(MEASURE);
    marked.clear();
    opening = itemId;
    openedAt = clock.now();
  } else if (itemId !== opening || marked.has(phase)) {
    return;
  }
  marked.add(phase);
  clock.mark(`drive:${phase}`, { detail: { item: itemId } });
  if (phase === "usable" && marked.has("open")) clock.measure(MEASURE, "drive:open", "drive:usable");
}
