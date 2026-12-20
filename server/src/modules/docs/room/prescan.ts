/**
 * A room load's work on its stored rows, made in the blocking pool. The room's document lives on the event loop,
 * so only the Yjs apply stays there. Code the pool's workers load: it imports only `yjs` and the depth index.
 *
 * The worker replays the rows as the load does (check, apply, commit what applied) on a document with the room
 * document's client id. Its index is the one the load would build. When every row applied, the document comes back
 * as small updates, which the load applies one at a time with the event loop free between them. Otherwise the load
 * replays the rows itself, skipping the refused ones. Each row's apply outcome comes back too. A load
 * whose own outcome differs (never seen; Yjs is deterministic) builds its index itself.
 */

import * as Y from "yjs";

import { Added, Depths, type Refusal, Runs } from "./depth.ts";
import { Spans } from "./depth/spans.ts";
import { SpanKey } from "./depth/wire.ts";
import { CHUNK_UNITS, applyUpdateLocal, chunked } from "./ydoc.ts";

/**
 * A [`Depths`] as typed arrays, which cross threads at the cost of a copy or none when moved. `heads` holds
 * `client, begin, end, runs` per client. `starts` and `depths` hold the runs, clients in `heads` order. `spans` holds
 * the span entries as `client, start, end, key` (key 0 `Col`, 1 `Row`).
 */
export interface DepthsWire {
  heads: Float64Array;
  starts: Float64Array;
  depths: Float64Array;
  spans: Float64Array | null;
}

const KEYS: readonly SpanKey[] = [SpanKey.Col, SpanKey.Row];

/** `d` as typed arrays (copies: `d` may change after). */
export function depthsWire(d: Depths): DepthsWire {
  let runs = 0;
  for (const r of d.clients.values()) {
    runs += r.starts.length;
  }
  const heads = new Float64Array(d.clients.size * 4);
  const starts = new Float64Array(runs);
  const depths = new Float64Array(runs);
  let c = 0;
  let at = 0;
  for (const [client, r] of d.clients) {
    heads.set([client, r.begin, r.end, r.starts.length], c * 4);
    starts.set(r.starts, at);
    depths.set(r.depths, at);
    at += r.starts.length;
    c += 1;
  }
  return { heads, starts, depths, spans: d.spans === null ? null : spansWire(d.spans.entries()) };
}

function spansWire(entries: [number, number, number, SpanKey][]): Float64Array {
  const out = new Float64Array(entries.length * 4);
  entries.forEach(([client, start, end, key], i) => {
    out.set([client, start, end, KEYS.indexOf(key)], i * 4);
  });
  return out;
}

/** The [`Depths`] [`depthsWire`] took apart. */
export function depthsFromWire(w: DepthsWire): Depths {
  const d = w.spans === null ? Depths.default() : Depths.withSpans();
  let at = 0;
  for (let c = 0; c < w.heads.length; c += 4) {
    const runs = new Runs();
    runs.begin = w.heads[c + 1] as number;
    runs.end = w.heads[c + 2] as number;
    const n = w.heads[c + 3] as number;
    runs.starts = Array.from(w.starts.subarray(at, at + n));
    runs.depths = Array.from(w.depths.subarray(at, at + n));
    at += n;
    d.clients.set(w.heads[c] as number, runs);
  }
  if (w.spans !== null) {
    const spans = new Spans();
    for (let i = 0; i < w.spans.length; i += 4) {
      const key = KEYS[w.spans[i + 3] as number] as SpanKey;
      spans.insert([w.spans[i] as number, w.spans[i + 1] as number], w.spans[i + 2] as number, key);
    }
    d.spans = spans;
  }
  return d;
}

/** Most runs or span entries in one piece of [`wirePieces`]. */
export const WIRE_STEP = 32_768;

const NONE = new Float64Array(0);

/**
 * `w` in pieces of at most `step` runs or span entries each, as views of its arrays. Committed in order, the pieces
 * build what `w` holds, so a large index can be taken in steps.
 */
export function wirePieces(w: DepthsWire, step: number): DepthsWire[] {
  const out: DepthsWire[] = [];
  let at = 0;
  for (let c = 0; c < w.heads.length; c += 4) {
    const [client, begin, end, n] = w.heads.subarray(c, c + 4) as unknown as [number, number, number, number];
    // At least one piece per client, so a client without runs is kept too.
    for (let i = 0; i === 0 || i < n; i += step) {
      const k = Math.min(n, i + step);
      const first = i === 0 ? begin : (w.starts[at + i] as number);
      const last = k < n ? (w.starts[at + k] as number) : end;
      out.push({
        heads: Float64Array.of(client, first, last, k - i),
        starts: w.starts.subarray(at + i, at + k),
        depths: w.depths.subarray(at + i, at + k),
        spans: null,
      });
    }
    at += n;
  }
  const spans = w.spans;
  if (spans !== null) {
    for (let i = 0; i < spans.length; i += step * 4) {
      out.push({ heads: NONE, starts: NONE, depths: NONE, spans: spans.subarray(i, i + step * 4) });
    }
  }
  return out;
}

/** What the depth check found for each stored row, and the index the load builds. */
export interface Prescanned {
  /** Per row: why the depth check refused it, or null */
  refusals: (Refusal | null)[];
  /** Per row: whether it applied (false when refused or when Yjs threw) */
  applied: boolean[];
  depths: DepthsWire;
  /**
   * When every row applied and nothing waits on missing content: the document the rows build, as small updates
   * ([`chunked`], then its deletions). The load applies them one at a time. Null: the load replays the rows.
   */
  chunks: Uint8Array[] | null;
}

/** The rows' depth check as the room load makes it (see the file comment). */
export function prescan(rows: Uint8Array[], client: number, spans: boolean): Prescanned {
  const doc = new Y.Doc();
  doc.clientID = client;
  const depths = spans ? Depths.withSpans() : Depths.default();
  const refusals: (Refusal | null)[] = [];
  const applied: boolean[] = [];
  doc.transact(() => {
    for (const blob of rows) {
      const added = depths.check(blob);
      if (!(added instanceof Added)) {
        refusals.push(added);
        applied.push(false);
        continue;
      }
      refusals.push(null);
      try {
        applyUpdateLocal(doc, blob);
      } catch {
        applied.push(false);
        continue;
      }
      applied.push(true);
      depths.commit(added);
    }
  });
  return { refusals, applied, depths: depthsWire(depths), chunks: chunksOf(doc, applied) };
}

// The rows' document in steps (see `Prescanned.chunks`).
function chunksOf(doc: Y.Doc, applied: boolean[]): Uint8Array[] | null {
  if (!applied.every((a) => a) || doc.store.pendingStructs !== null || doc.store.pendingDs !== null) {
    return null;
  }
  const deletions = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(doc));
  return [...chunked(doc, new Map(), CHUNK_UNITS), deletions];
}
