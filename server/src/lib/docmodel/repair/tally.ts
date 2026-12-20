// Changes `repair` made in place: attr values clamped or reset, and U+0000 removed. Reported by block in the Yjs
// read's `Damage`.

/** A value put in its stored form (a person id lowercased): reported in `attr_fixes`, never counted as a reset. */
export const LOWERED = "lowered";

/** A `&mut usize` counter: `stripNul` adds to `value`. */
export interface Count {
  value: number;
}

/**
 * The changes cleaning made to one node or mark: `[attr, "reset" | "clamped" | "lowered"]` in order, and U+0000
 * removed.
 */
export class Found {
  reset: [string, string][] = [];
  nul = 0;

  static default(): Found {
    return new Found();
  }

  /** Notes that `attr` was `how` (clamped or reset) and passes its new value on. */
  note<T>(attr: string, how: string, v: T): T {
    this.reset.push([attr, how]);
    return v;
  }
}

/** Whether the matching `enter` entered a block (Rust `flag!` enum). */
export type Entry = "Entered" | "Skipped";
export const Entry = {
  Entered: "Entered",
  Skipped: "Skipped",
  /** `From<bool>`: `true` is `Entered`. */
  from(b: boolean): Entry {
    return b ? "Entered" : "Skipped";
  },
} as const;

/** Everything one repair changed in place. */
export class Fixes {
  /** Attr values not kept as given: clamped into range or reset to the default. */
  attrsReset = 0;
  /** U+0000 characters removed from text and string attrs. */
  nulRemoved = 0;
  /**
   * Block id → "attr `<name>` reset" (or clamped): the first change in that block or an inline node inside it.
   * A Rust `BTreeMap`: iterate it with `json.sortedMapEntries`.
   */
  byBlock = new Map<string, string>();
  /** The first input node nested past anything repair reads (`Damage.cut`), when it cut any. */
  cut: string | undefined = undefined;
  /** Ids of the blocks around the node being repaired, innermost last. */
  private stack: string[] = [];

  static default(): Fixes {
    return new Fixes();
  }

  /** Enters a node; true when it is a block with an id (then `leave` pops it). */
  enter(id: string | undefined): boolean {
    if (id === undefined) return false;
    this.stack.push(id);
    return true;
  }

  leave(entered: Entry): void {
    if (entered === Entry.Entered) this.stack.pop();
  }

  /** Text with nowhere to go below `MAX_DEPTH` is a cut (`Damage.cut`), never a silent loss: names its block. */
  lostText(): void {
    const last = this.stack[this.stack.length - 1];
    const at = last === undefined ? "the page" : `block ${last}`;
    if (this.cut === undefined) this.cut = `text nested past the depth limit in ${at}`;
  }

  /** Counts U+0000 removed from content that is not kept as itself (an inline atom shown as its text). */
  nul(removed: number): void {
    this.nulRemoved += removed;
  }

  /** Counts a kept node's changes under its own id, else under the enclosing block's. */
  commit(own: string | undefined, found: Found): void {
    this.nulRemoved += found.nul;
    for (const [, how] of found.reset) if (how !== LOWERED) this.attrsReset += 1;
    const first = found.reset[0];
    if (first === undefined) return;
    const [attr, how] = first;
    const id = own ?? this.stack[this.stack.length - 1];
    if (id !== undefined && !this.byBlock.has(id)) {
      this.byBlock.set(id, `attr \`${attr}\` ${how}`);
    }
  }
}

/**
 * `s` without U+0000, adding how many were removed to `removed` (Rust `&mut usize`: pass a `Count`; a plain number
 * is accepted and discards the count, like `&mut 0`).
 */
export function stripNul(s: string, removed?: Count | number): string {
  if (!s.includes("\0")) return s;
  const out = s.replaceAll("\0", "");
  if (typeof removed === "object") removed.value += s.length - out.length;
  return out;
}
