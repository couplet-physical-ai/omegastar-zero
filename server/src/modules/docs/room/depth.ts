/**
 * Nesting bounds for room documents, checked before the engine sees an update. The engine recurses on nested content.
 * Each element's depth comes from its parent or origin through a per-room index, so many small updates count too.
 */

import { OmzError } from "../../../core/worker.ts";
import { containers, staleReference, strandedEmptyGc } from "./depth/resolve.ts";
import { Spans, scan as scanSpans } from "./depth/spans.ts";
import { type Id, read, Refused, type Struct, structEnd } from "./depth/wire.ts";

export * as strikes from "./depth/strikes.ts";

/** Deepest shared type (a root type's children are at 1). Pages need 49 (docmodel's 48 + text), canvases 4. */
export const MAX_NESTING = 64;
/** Deepest array/map nesting inside one value (`serde_json`'s own limit, so every JSON the server takes fits). */
export const MAX_VALUE_DEPTH = 128;
/** Container depth of elements yrs garbage-collected (their content and anything placed against them is gone). */
export const COLLECTED = 255;

/** Why an update was not applied. */
export type Refusal =
  /** Nests a shared type or a value too deep */
  | { kind: "TooDeep"; depth: number }
  /** Content rooms never hold (subdocuments, weak links) */
  | { kind: "Unsupported"; what: string }
  /** Not a whole lib0-v1 update as yrs reads it */
  | { kind: "Malformed"; what: string }
  /** Depends on elements this document does not have (the sender must re-sync) */
  | { kind: "Missing" }
  /** Sets a table cell's `colspan`/`rowspan` (named) to anything but a whole number in range (docs rooms) */
  | { kind: "TableTooLarge"; what: string };

const HINT_TOO_DEEP =
  "Shared types nest at most 64 deep and values at most 128; subdocuments and weak links are refused.";

export const Refusal = {
  /** The typed error a refused update answers with (a socket closes 1007 when malformed or missing, else 1008). */
  error(r: Refusal): OmzError {
    switch (r.kind) {
      case "TooDeep":
        return refused("room_too_deep", `content nested ${r.depth} deep`);
      case "Unsupported":
        return refused("room_update_unsupported", `${r.what} are not supported`);
      case "Malformed":
        return badUpdate(`invalid update: ${r.what}`);
      case "Missing":
        return badUpdate("the update depends on content the document lacks");
      case "TableTooLarge":
        return tableTooLarge(r.what);
    }
  },

  /** Rust's `Debug` text of a refusal (for logs). */
  debug(r: Refusal): string {
    switch (r.kind) {
      case "TooDeep":
        return `TooDeep { depth: ${r.depth} }`;
      case "Missing":
        return "Missing";
      default:
        return `${r.kind}(${JSON.stringify(r.what)})`;
    }
  },

  /** Structural equality (`PartialEq`). */
  equals(a: Refusal, b: Refusal): boolean {
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
      case "TooDeep":
        return a.depth === (b as { depth: number }).depth;
      case "Missing":
        return true;
      default:
        return a.what === (b as { what: string }).what;
    }
  },
};

// `room::bad_update`: a message or update the room cannot read (a socket closes 1007). Built here rather than
// imported from the room module, which imports this file.
function badUpdate(message: string): OmzError {
  return OmzError.badRequest("docs_bad_update", message);
}

function tableTooLarge(key: string): OmzError {
  return OmzError.domain(
    422,
    "docs_table_too_large",
    `a table cell's ${key} is not a whole number in range`,
    "colspan is a whole number from 1 to 1000 and rowspan one from 1 to 65534.",
  );
}

function refused(code: string, message: string): OmzError {
  return OmzError.domain(422, code, message, HINT_TOO_DEEP);
}

/** Runs of clocks of one client, each with one container depth (contiguous from `begin` to `end`). */
export class Runs {
  begin = 0;
  end = 0;
  starts: number[] = [];
  depths: number[] = [];

  get(clock: number): number | null {
    if (clock < this.begin || clock >= this.end) return null;
    const i = partitionPoint(this.starts, clock);
    if (i === 0) return null;
    return this.depths[i - 1] ?? null;
  }

  push(start: number, end: number, depth: number): void {
    if (this.starts.length === 0) this.begin = start;
    if (this.depths[this.depths.length - 1] !== depth) {
      this.starts.push(start);
      this.depths.push(depth);
    }
    this.end = end;
  }

  extend(more: Runs): void {
    const n = more.starts.length;
    for (let i = 0; i < n; i++) {
      const end = i + 1 < n ? (more.starts[i + 1] as number) : more.end;
      this.push(more.starts[i] as number, end, more.depths[i] as number);
    }
  }

  /** Segments `[start, end, depth]` in clock order. */
  segments(): [number, number, number][] {
    const n = this.starts.length;
    const out: [number, number, number][] = [];
    for (let i = 0; i < n; i++) {
      const end = i + 1 < n ? (this.starts[i + 1] as number) : this.end;
      out.push([this.starts[i] as number, end, this.depths[i] as number]);
    }
    return out;
  }

  clone(): Runs {
    const copy = new Runs();
    copy.begin = this.begin;
    copy.end = this.end;
    copy.starts = this.starts.slice();
    copy.depths = this.depths.slice();
    return copy;
  }

  equals(other: Runs): boolean {
    return (
      this.begin === other.begin &&
      this.end === other.end &&
      sameNumbers(this.starts, other.starts) &&
      sameNumbers(this.depths, other.depths)
    );
  }
}

/** How many of the sorted `starts` are `<= clock` (Rust's `partition_point(|s| *s <= clock)`). */
function partitionPoint(starts: number[], clock: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((starts[mid] as number) <= clock) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function sameNumbers(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Container depth of every element of one document, as runs of clocks per client (contiguous from clock 0). */
export class Depths {
  clients = new Map<number, Runs>();
  /** The elements that are table span values, when spans are bounded (docs rooms) */
  spans: Spans | null = null;

  /** `Depths::default()`: an index without span bounds. */
  static default(): Depths {
    return new Depths();
  }

  /** An index that also bounds table spans (docs rooms): new updates setting a bad span are refused. */
  static withSpans(): Depths {
    const d = new Depths();
    d.spans = new Spans();
    return d;
  }

  // An empty index of the same kind, for what an update adds.
  private emptyLike(): Depths {
    const d = new Depths();
    d.spans = this.spans === null ? null : new Spans();
    return d;
  }

  /** Checks updates (applied together, in order) against this document without changing it. */
  admit(updates: Uint8Array[]): Refusal | null {
    const add = this.emptyLike();
    return caught(() => {
      let divergence: string | null = null;
      for (const u of updates) {
        const d = scan(this, add, u, true);
        divergence ??= d;
      }
      diverged(divergence);
    });
  }

  /** Checks one update and records its elements (what each transaction produced). */
  record(update: Uint8Array): Refusal | null {
    const add = this.emptyLike();
    const refusal = caught(() => diverged(scan(this, add, update, true)));
    if (refusal !== null) return refusal;
    this.commit(new Added(add));
    return null;
  }

  /** [`Depths.record`] in two steps, for a stored row (replayed: spans are indexed, never refused). */
  check(update: Uint8Array): Added | Refusal {
    const add = this.emptyLike();
    const refusal = caught(() => diverged(scan(this, add, update, false)));
    return refusal ?? new Added(add);
  }

  commit(added: Added): void {
    const { clients, spans } = added.depths;
    for (const [client, runs] of clients) {
      let mine = this.clients.get(client);
      if (mine === undefined) {
        mine = new Runs();
        this.clients.set(client, mine);
      }
      mine.extend(runs);
    }
    if (this.spans !== null && spans !== null) this.spans.extend(spans);
  }

  /** The container depth of one element (0 = in a root type), `null` when unknown or garbage-collected. */
  containerDepth(client: number, clock: number): number | null {
    const d = this.get([client, clock]);
    return d === COLLECTED ? null : d;
  }

  /** Runs held (memory is about 5 bytes per run in Rust). */
  runs(): number {
    let n = 0;
    for (const r of this.clients.values()) n += r.starts.length;
    return n;
  }

  /** Deepest container depth of any live element (collected ones ignored); 0 for an empty document. */
  maxDepth(): number {
    let max = 0;
    for (const r of this.clients.values()) {
      for (const d of r.depths) {
        if (d !== COLLECTED && d > max) max = d;
      }
    }
    return max;
  }

  /** Same elements and depths as `rebuilt` (from a snapshot), except where the snapshot holds collected ones. */
  agreesWith(rebuilt: Depths): boolean {
    if (this.clients.size !== rebuilt.clients.size) return false;
    for (const [c, r] of rebuilt.clients) {
      const mine = this.clients.get(c);
      if (mine === undefined || !agree(mine, r)) return false;
    }
    return true;
  }

  /** A deep copy (`Clone`). */
  clone(): Depths {
    const copy = new Depths();
    for (const [c, r] of this.clients) copy.clients.set(c, r.clone());
    copy.spans = this.spans === null ? null : this.spans.clone();
    return copy;
  }

  /** Structural equality (`PartialEq`). */
  equals(other: Depths): boolean {
    if (this.clients.size !== other.clients.size) return false;
    for (const [c, r] of this.clients) {
      const theirs = other.clients.get(c);
      if (theirs === undefined || !r.equals(theirs)) return false;
    }
    if (this.spans === null || other.spans === null) return this.spans === other.spans;
    return this.spans.equals(other.spans);
  }

  get([client, clock]: Id): number | null {
    const runs = this.clients.get(client);
    return runs === undefined ? null : runs.get(clock);
  }

  end(client: number): number {
    return this.clients.get(client)?.end ?? 0;
  }
}

function agree(mine: Runs, rebuilt: Runs): boolean {
  const sameSpan = mine.begin === rebuilt.begin && mine.end === rebuilt.end;
  if (!sameSpan) return false;
  const ours = mine.segments();
  return rebuilt
    .segments()
    .every(([s, e, d]) => d === COLLECTED || ours.every((m) => disjointOr(m, s, e, d)));
}

function disjointOr([ms, me, md]: [number, number, number], s: number, e: number, d: number): boolean {
  return me <= s || ms >= e || md === d;
}

/** What one checked update adds to a document's [`Depths`]. */
export class Added {
  constructor(readonly depths: Depths) {}
}

/** The document as seen by one batch: what it has, plus what earlier updates of the batch add. */
export class View {
  constructor(
    readonly base: Depths,
    readonly add: Depths,
  ) {}

  end(client: number): number {
    const r = this.add.clients.get(client);
    return r === undefined ? this.base.end(client) : r.end;
  }

  get(id: Id): number | null {
    return this.base.get(id) ?? this.add.get(id);
  }
}

// Runs `f`; the refusal it raised (Rust's `Err`), else null. Anything else thrown is a bug and propagates.
function caught(f: () => void): Refusal | null {
  try {
    f();
    return null;
  } catch (e) {
    if (e instanceof Refused) return e.refusal;
    throw e;
  }
}

// Refuses (as malformed) bytes Yjs would read differently from yrs, once nothing yrs refuses is left.
function diverged(divergence: string | null): void {
  if (divergence !== null) throw new Refused({ kind: "Malformed", what: divergence });
}

// Measures one update into `add`, refusing (throwing) what yrs refuses; returns where Yjs would read it differently.
function scan(base: Depths, add: Depths, bytes: Uint8Array, strict: boolean): string | null {
  const { structs, divergence: unread, empty_gcs } = read(bytes, strict && base.spans !== null);
  const view = new View(base, add);
  const { found, divergence: placed } = containers(view, structs);
  const divergence =
    unread ?? placed ?? staleReference(view, structs, found) ?? strandedEmptyGc(view, empty_gcs);
  structs.forEach((s, i) => tooDeep(s, found[i] ?? null));
  if (base.spans !== null && add.spans !== null) {
    scanSpans(base.spans, add.spans, structs, found, strict);
  }
  structs.forEach((s, i) => {
    const c = found[i] ?? null;
    if (c === null) return;
    const known = add.clients.get(s.client);
    const end = known === undefined ? base.end(s.client) : known.end;
    if (structEnd(s) > end) {
      let runs = known;
      if (runs === undefined) {
        runs = new Runs();
        add.clients.set(s.client, runs);
      }
      runs.push(Math.max(s.clock, end), structEnd(s), c);
    }
  });
  return divergence;
}

function tooDeep(s: Struct, container: number | null): void {
  const isType = s.kind.kind === "Item" && s.kind.is_type;
  if (container !== null && isType && container !== COLLECTED && container >= MAX_NESTING) {
    throw new Refused({ kind: "TooDeep", depth: container + 1 });
  }
}
