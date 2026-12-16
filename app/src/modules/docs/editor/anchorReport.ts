// Which inline threads are placed in the text and which are orphaned, reported change-only and at most once per
// animation frame (the server no longer says). No Yjs here: DocStatic reports through it too.
import type { AnchorsResolved } from "./types";

/** Thread ids split by `placed`, in input order. */
export function splitPlaced(ids: readonly string[], placed: (id: string) => boolean): AnchorsResolved {
  const out: AnchorsResolved = { placed: [], orphaned: [] };
  for (const id of ids) (placed(id) ? out.placed : out.orphaned).push(id);
  return out;
}

const keyOf = (r: AnchorsResolved) => JSON.stringify([[...r.placed].toSorted(), [...r.orphaned].toSorted()]);

/** Passes a result on only when its sets differ from the last one passed. */
export function changesOnly(fire: (r: AnchorsResolved) => void): (r: AnchorsResolved) => void {
  let last: string | null = null;
  return (r) => {
    const key = keyOf(r);
    if (key === last) return;
    last = key;
    fire(r);
  };
}

/** `schedule(compute)` runs the latest `compute` once on the next animation frame and passes changed sets on. */
export function anchorReporter(fire: (r: AnchorsResolved) => void) {
  const pass = changesOnly(fire);
  let frame = 0;
  let compute: (() => AnchorsResolved) | null = null;
  return {
    schedule(next: () => AnchorsResolved) {
      compute = next;
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        if (compute) pass(compute());
      });
    },
    stop() {
      cancelAnimationFrame(frame);
      frame = 0;
      compute = null;
    },
  };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
