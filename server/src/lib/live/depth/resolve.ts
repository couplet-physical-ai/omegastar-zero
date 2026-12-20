/**
 * The container depth of each new struct of an update.
 * It comes from the explicit parent, else the origin, else the right origin, which is yrs's own rule.
 * Each is looked up in the document, or resolved first in the same update. No recursion.
 */

import { COLLECTED, type View } from "../depth.ts";
import { type EmptyGc, type Id, malformed, type Parent, refuse, type Struct, structEnd } from "./wire.ts";

/**
 * A struct's slot: `OLD`, `TODO`, `BUSY`, or its container depth from 0 to 255 once done.
 * `OLD` is a struct the document already has, or a skip: nothing to record.
 */
type Slot = number;
const OLD: Slot = -1;
const TODO: Slot = -2;
const BUSY: Slot = -3;

/** A depth found, or the struct (index) to resolve first. */
type Look = { known: number } | { need: number };

function missing(): never {
  return refuse({ kind: "Missing" });
}

/**
 * Container depth per struct, `null` for skips and structs the document already has.
 * Refuses (throws) an update yrs would not apply in full now: gaps, unknown origins or parents.
 * Also refuses one that refers forward or in a cycle.
 */
export function containers(view: View, structs: Struct[]): Containers {
  const cx = new Ctx(view, structs);
  for (let i = 0; i < structs.length; i++) {
    if (cx.slots[i] === TODO) cx.visit(i);
  }
  return { found: cx.slots.map((s) => (s >= 0 ? s : null)), divergence: cx.divergence };
}

/** Container depth per struct (`null` for skips and structs the document has), and where Yjs would place a struct
 * otherwise than yrs (see [`Ctx.splitPlacement`]). */
export interface Containers {
  found: (number | null)[];
  divergence: string | null;
}

class Ctx {
  /** Each client's structs: their index range (an update lists one client's structs together) */
  readonly by_client = new Map<number, [number, number]>();
  readonly slots: Slot[];
  divergence: string | null = null;

  constructor(
    readonly view: View,
    readonly structs: Struct[],
  ) {
    structs.forEach((s, i) => {
      const range = this.by_client.get(s.client);
      if (range === undefined) this.by_client.set(s.client, [i, i + 1]);
      else range[1] = i + 1;
    });
    this.slots = Array.from({ length: structs.length }, () => OLD);
    for (const [client, [from, to]] of this.by_client) {
      const slots = slotsOf(structs.slice(from, to), view.end(client));
      for (let k = 0; k < slots.length; k++) this.slots[from + k] = slots[k] as Slot;
    }
  }

  visit(start: number): void {
    const stack = [start];
    for (;;) {
      const i = stack[stack.length - 1];
      if (i === undefined) return;
      const look = this.step(i);
      if ("known" in look) {
        this.slots[i] = look.known;
        stack.pop();
      } else if (this.slots[look.need] === BUSY) {
        malformed("reference cycle");
      } else {
        this.slots[i] = BUSY;
        stack.push(look.need);
      }
    }
  }

  private step(i: number): Look {
    const s = this.structs[i] as Struct;
    if (s.kind.kind !== "Item") return { known: COLLECTED };
    const { origin, right, parent } = s.kind;
    const parentId = parent.kind === "Of" ? parent.id : null;
    const found: (number | null)[] = [null, null, null];
    const ids = [origin, right, parentId];
    for (let k = 0; k < 3; k++) {
      const id = ids[k];
      if (id === null || id === undefined) continue;
      const look = this.look(s, id);
      if ("known" in look) found[k] = look.known;
      else return look;
    }
    return { known: this.container(s, parent, found) };
  }

  private look(s: Struct, id: Id): Look {
    const [client, clock] = id;
    if (client === s.client && clock >= s.clock) {
      malformed("a reference to a later element of the same client");
    }
    if (clock < this.view.end(client)) {
      const d = this.view.get(id);
      return d === null ? missing() : { known: d };
    }
    const j = this.find(id);
    if (j === null) return missing();
    const slot = this.slots[j] as Slot;
    if (slot >= 0) return { known: slot };
    if (slot === TODO || slot === BUSY) return { need: j };
    return missing();
  }

  private find([client, clock]: Id): number | null {
    const range = this.by_client.get(client);
    if (range === undefined) return null;
    const [from, to] = range;
    // partition_point(|s| s.clock <= clock) over structs[from..to], minus one
    let lo = from;
    let hi = to;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.structs[mid] as Struct).clock <= clock) lo = mid + 1;
      else hi = mid;
    }
    if (lo === from) return null;
    const i = lo - 1;
    return clock < structEnd(this.structs[i] as Struct) ? i : null;
  }

  // yrs takes the explicit parent, else its left neighbour's unless yrs collected it since, else the right origin's.
  // The left neighbour is the origin, or the stored part of a continued struct.
  // The index never sees collection, so the deepest counts.
  private container(s: Struct, parent: Parent, found: (number | null)[]): number {
    let own: number | null;
    switch (parent.kind) {
      case "Root":
        own = 0;
        break;
      case "Of": {
        const d = live(found[2] ?? null);
        own = d === null ? null : Math.min(Math.min(d + 1, 255), COLLECTED - 1);
        break;
      }
      case "Inherited":
        own = maxOption(live(found[0] ?? null), live(found[1] ?? null));
        break;
    }
    const stored = this.storedPart(s);
    if (s.clock < this.view.end(s.client)) this.splitPlacement(parent, found, stored);
    return maxOption(own, live(stored)) ?? COLLECTED;
  }

  /**
   * DIVERGENCE (Yjs): a new struct that continues one the document holds is split at the stored part.
   * yrs places the new part by its explicit parent, else by the stored part.
   * Yjs places it by its explicit parent, else its origin, else its right origin.
   * Yjs links it after the stored part and writes the stored part as its origin in the update the index records.
   * So the new part must lie as deep as the stored part, which must be live: after a collected one Yjs throws.
   * A struct Yjs collects anyway, by a reference it collected, is fine.
   * A real sender's continued struct always lies with its stored part.
   */
  private splitPlacement(parent: Parent, found: (number | null)[], stored: number | null): void {
    if (found.some((d) => d === COLLECTED)) return;
    let own: number | null;
    switch (parent.kind) {
      case "Root":
        own = 0;
        break;
      case "Of":
        own = found[2] === null || found[2] === undefined ? null : found[2] + 1;
        break;
      case "Inherited":
        own = found[0] ?? found[1] ?? null;
        break;
    }
    if (own === null) return;
    if (stored === COLLECTED || stored !== own) {
      this.divergence ??= "a continued element placed apart from what the document holds of it";
    }
  }

  // The last element the document has of a struct that continues its clocks (yrs splits the struct there).
  private storedPart(s: Struct): number | null {
    const end = this.view.end(s.client);
    if (s.clock < end) {
      const d = this.view.get([s.client, end - 1]);
      return d === null ? missing() : d;
    }
    return null;
  }
}

/**
 * DIVERGENCE (Yjs): yrs skips an element the document already has, whatever it refers to.
 * Yjs still resolves its references first.
 * A reference to another client's content the document lacks leaves the update pending.
 * A reference to its own client's content past what the document holds throws mid-apply.
 * A real sender's references are always held, since they were integrated before the element was.
 * Returns why such an update must be refused, if it must; `found` is what [`containers`] returned.
 */
export function staleReference(view: View, structs: Struct[], found: (number | null)[]): string | null {
  const by_client = new Map<number, [number, number]>();
  structs.forEach((s, i) => {
    const range = by_client.get(s.client);
    if (range === undefined) by_client.set(s.client, [i, i + 1]);
    else range[1] = i + 1;
  });
  const isNew = ([client, clock]: Id): boolean => {
    const range = by_client.get(client);
    if (range === undefined) return false;
    let lo = range[0];
    let hi = range[1];
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((structs[mid] as Struct).clock <= clock) lo = mid + 1;
      else hi = mid;
    }
    if (lo === range[0]) return false;
    const j = lo - 1;
    return clock < structEnd(structs[j] as Struct) && (found[j] ?? null) !== null;
  };
  for (let i = 0; i < structs.length; i++) {
    const s = structs[i] as Struct;
    if (found[i] !== null || s.kind.kind !== "Item") continue;
    const { origin, right, parent } = s.kind;
    for (const id of [origin, right, parent.kind === "Of" ? parent.id : null]) {
      if (id === null) continue;
      const [client, clock] = id;
      if (clock < view.end(client)) continue;
      if (client !== s.client && isNew(id)) continue;
      return "an element the document holds refers to content it lacks";
    }
  }
  return null;
}

/**
 * DIVERGENCE (Yjs): an empty GC block changes nothing in yrs.
 * Yjs keeps one that starts past the client's clocks pending.
 * Returns why such an update must be refused, if it must.
 */
export function strandedEmptyGc(view: View, empty: EmptyGc[]): string | null {
  for (const { client, clock, after } of empty) {
    if (clock > Math.max(view.end(client), after ?? 0)) return "an empty block past the document's clocks";
  }
  return null;
}

function live(d: number | null): number | null {
  return d === null || d === COLLECTED ? null : d;
}

/** `Option::max`: `None` is below every `Some`. */
function maxOption(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

// One client's structs: gaps (a struct past what the document and this update hold) are missing dependencies.
function slotsOf(run: Struct[], end: number): Slot[] {
  let known = end;
  const out: Slot[] = [];
  for (const s of run) {
    if (s.kind.kind === "Skip") {
      out.push(OLD);
      continue;
    }
    if (s.clock > known) missing();
    known = Math.max(known, structEnd(s));
    out.push(structEnd(s) > end ? TODO : OLD);
  }
  return out;
}
