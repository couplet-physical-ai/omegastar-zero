/**
 * Table spans in docs rooms: a new element that sets `colspan`/`rowspan` to anything but a whole number in range
 * is refused (the editor and docs-model share the bounds). An overwrite has no key: it inherits its origin's.
 */

import { type Id, malformed, refuse, SpanKey, type SpanValue, type Struct, structEnd } from "./wire.ts";

/** One client's span elements, sorted by first clock. */
interface ClientSpans {
  starts: number[];
  ends: number[];
  keys: SpanKey[];
}

/** Elements that are span values: (client, first clock) → (end clock, key). An ordered map, as Rust's `BTreeMap`. */
export class Spans {
  private readonly clients = new Map<number, ClientSpans>();

  /** The key of the span element holding `(client, clock)`, if any. */
  get([client, clock]: Id): SpanKey | null {
    const c = this.clients.get(client);
    if (c === undefined) return null;
    // The last entry at or before `clock` (an earlier client's entry never matches).
    const i = upperBound(c.starts, clock) - 1;
    if (i < 0) return null;
    return clock < (c.ends[i] as number) ? (c.keys[i] as SpanKey) : null;
  }

  /** Inserts or replaces the entry at `(client, clock)`. */
  insert([client, clock]: Id, end: number, key: SpanKey): void {
    let c = this.clients.get(client);
    if (c === undefined) {
      c = { starts: [], ends: [], keys: [] };
      this.clients.set(client, c);
    }
    const i = upperBound(c.starts, clock);
    if (i > 0 && c.starts[i - 1] === clock) {
      c.ends[i - 1] = end;
      c.keys[i - 1] = key;
      return;
    }
    c.starts.splice(i, 0, clock);
    c.ends.splice(i, 0, end);
    c.keys.splice(i, 0, key);
  }

  extend(more: Spans): void {
    for (const [client, c] of more.clients) {
      c.starts.forEach((start, i) => this.insert([client, start], c.ends[i] as number, c.keys[i] as SpanKey));
    }
  }

  /** Every entry in key order: `[client, start, end, key]`. */
  entries(): [number, number, number, SpanKey][] {
    const out: [number, number, number, SpanKey][] = [];
    for (const client of [...this.clients.keys()].toSorted((a, b) => a - b)) {
      const c = this.clients.get(client) as ClientSpans;
      c.starts.forEach((start, i) => out.push([client, start, c.ends[i] as number, c.keys[i] as SpanKey]));
    }
    return out;
  }

  clone(): Spans {
    const copy = new Spans();
    for (const [client, c] of this.clients) {
      copy.clients.set(client, { starts: c.starts.slice(), ends: c.ends.slice(), keys: c.keys.slice() });
    }
    return copy;
  }

  equals(other: Spans): boolean {
    const a = this.entries();
    const b = other.entries();
    return a.length === b.length && a.every((e, i) => e.every((v, k) => v === b[i]?.[k]));
  }
}

/** How many of the sorted `starts` are `<= clock`. */
function upperBound(starts: number[], clock: number): number {
  let lo = 0;
  let hi = starts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((starts[mid] as number) <= clock) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Records the span values among the new structs (`containers[i]` set) into `add`; `strict` refuses (throws) a bad
 * value.
 */
export function scan(
  base: Spans,
  add: Spans,
  structs: Struct[],
  containers: (number | null)[],
  strict: boolean,
): void {
  const keys = new Keys(base, add, structs, containers).resolve();
  structs.forEach((s, i) => {
    const key = keys[i] ?? null;
    if (key === null || s.kind.kind !== "Item") return;
    if (strict) judge(key, s.kind.value);
    add.insert([s.client, s.clock], structEnd(s), key);
  });
}

// Whole numbers from 1 to the key's bound, or deleted content; anything else is refused.
function judge(key: SpanKey, value: SpanValue): void {
  if (value.kind === "Gone") return;
  if (value.kind === "Whole" && value.lo >= 1 && value.hi <= SpanKey.max(key)) return;
  refuse({ kind: "TableTooLarge", what: SpanKey.name(key) });
}

/** Not looked up yet (Rust's outer `None`); `null` = looked up, no key. */
const UNKNOWN = undefined;

class Keys {
  readonly fresh: boolean[];
  readonly by_client = new Map<number, [number, number]>();
  /** `undefined` until resolved; then the struct's span key, if any */
  readonly keys: (SpanKey | null | undefined)[];

  constructor(
    readonly base: Spans,
    readonly add: Spans,
    readonly structs: Struct[],
    containers: (number | null)[],
  ) {
    structs.forEach((s, i) => {
      const range = this.by_client.get(s.client);
      if (range === undefined) this.by_client.set(s.client, [i, i + 1]);
      else range[1] = i + 1;
    });
    this.fresh = containers.map((c) => c !== null);
    this.keys = Array.from({ length: structs.length }, (): SpanKey | null | undefined => UNKNOWN);
  }

  // References were checked acyclic by `resolve`; the stack bound only guards that promise.
  resolve(): (SpanKey | null)[] {
    const n = this.structs.length;
    for (let start = 0; start < n; start++) {
      const stack = [start];
      for (;;) {
        const i = stack[stack.length - 1];
        if (i === undefined) break;
        if (stack.length > n) malformed("reference cycle");
        const step = this.step(i);
        if (step.wait === null) {
          this.keys[i] = step.key;
          stack.pop();
        } else {
          stack.push(step.wait);
        }
      }
    }
    return this.keys.map((k) => k ?? null);
  }

  // The key of new struct `i` (its own, else its origin's, else its right origin's), or the struct it waits on.
  private step(i: number): { key: SpanKey | null; wait: null } | { key: null; wait: number } {
    const known = this.keys[i];
    if (known !== UNKNOWN) return { key: known, wait: null };
    const s = this.structs[i] as Struct;
    if (s.kind.kind !== "Item") return { key: null, wait: null };
    const { parent, origin, right, key } = s.kind;
    const fresh = this.fresh[i] as boolean;
    if (!fresh || parent.kind !== "Inherited") return { key: fresh ? key : null, wait: null };
    let fromOrigin: SpanKey | null = null;
    if (origin !== null) {
      const at = this.keyAt(origin);
      if (at.wait !== null) return at;
      fromOrigin = at.key;
    }
    let fromRight: SpanKey | null = null;
    if (right !== null) {
      const at = this.keyAt(right);
      if (at.wait !== null) return at;
      fromRight = at.key;
    }
    return { key: fromOrigin ?? fromRight, wait: null };
  }

  private keyAt(id: Id): { key: SpanKey | null; wait: null } | { key: null; wait: number } {
    const j = this.find(id);
    if (j !== null) {
      const k = this.keys[j];
      return k === UNKNOWN ? { key: null, wait: j } : { key: k, wait: null };
    }
    return { key: this.base.get(id) ?? this.add.get(id), wait: null };
  }

  // The new struct of this update that holds `id`.
  private find([client, clock]: Id): number | null {
    const range = this.by_client.get(client);
    if (range === undefined) return null;
    const [from, to] = range;
    let lo = from;
    let hi = to;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.structs[mid] as Struct).clock <= clock) lo = mid + 1;
      else hi = mid;
    }
    if (lo === from) return null;
    const i = lo - 1;
    return clock < structEnd(this.structs[i] as Struct) && this.fresh[i] ? i : null;
  }
}
