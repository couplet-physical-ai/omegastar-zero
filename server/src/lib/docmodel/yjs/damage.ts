// What a read could not represent faithfully, by block id, so block ops never silently drop it.
import * as json from "../json.ts";
import type { JsonObject } from "../json.ts";
import type { Node } from "../model.ts";
import { cleanAttrs } from "../repair.ts";
import type { Fixes } from "../repair.ts";
import { attrNeeded, schema } from "../schema.ts";

/**
 * Details of repairs made while reading. Ops refuse unreadable blocks with `BlockNotEditable`.
 * `writeY` leaves them in place. `json.sortedMapEntries` orders map output by key.
 */
export class Damage {
  /** Blocks left out of the read document (a required attr missing or invalid): id → reason. */
  unreadable = new Map<string, string>();
  /** Blocks whose inline content lost a node on read (shown as its text, or skipped): id → reason. */
  lossy = new Map<string, string>();
  /** Elements of a node type this schema does not know (written by a newer editor), in document order. */
  unknown: UnknownElement[] = [];
  /** How many elements were not read as themselves: unknown elements, unreadable blocks and inline atoms. */
  elements = 0;
  /** The first element the page budget left out (its block id, else `<tag>@<path>`) when the read stopped there. */
  cut: string | undefined = undefined;
  /**
   * Handle → id of the nearest readable enclosing block for each unreadable, unknown, or cut handle.
   * The page itself has no enclosing block.
   */
  holders = new Map<string, string>();
  /**
   * Attr values read out of their rule: clamped into range (numbers) or reset to the default. Not in `elements`
   * and not `lossy`: writes diff against the read, so a stored value nobody changes stays as stored.
   */
  attrsReset = 0;
  /**
   * Block id → first attr fix, such as "attr `<name>` reset", "clamped", or "lowered".
   * Fixes for inline nodes and marks are recorded against their block.
   * Report-only: a lowered person id does not increment `attrsReset`, so `isEmpty` remains true.
   */
  attrFixes = new Map<string, string>();
  /** U+0000 characters removed from text and string attrs (PostgreSQL text and jsonb cannot hold them). */
  nulRemoved = 0;
  /**
   * Block ids of tables over `MAX_TABLE_CELLS`, in document order.
   * Report-only: excluded from `isEmpty`, never a holder, and never a reason to refuse an op or write.
   * A write may keep or shrink these tables, but cannot grow them.
   */
  oversizedTables: string[] = [];

  static default(): Damage {
    return new Damage();
  }

  isEmpty(): boolean {
    const fixed = this.attrsReset > 0 || this.nulRemoved > 0;
    return this.elements === 0 && this.lossy.size === 0 && this.cut === undefined && !fixed;
  }

  /** Adds repair counts and the first attr fix for each block.
   * Stores the input cut when none is set, and removes U+0000 from report reasons.
   */
  addFixes(f: Fixes): void {
    this.attrsReset += f.attrsReset;
    this.nulRemoved += f.nulRemoved;
    if (this.cut === undefined) this.cut = f.cut;
    for (const [id, why] of json.sortedMapEntries(f.byBlock)) {
      if (!this.attrFixes.has(id)) this.attrFixes.set(id, why);
    }
    for (const m of [this.lossy, this.unreadable, this.attrFixes]) {
      for (const [k, why] of m) m.set(k, storable(why));
    }
  }

  /** The unknown element stored under `blockId`, if one is. */
  unknownWithId(blockId: string): UnknownElement | undefined {
    return this.unknown.find((u) => u.blockId === blockId);
  }

  /** `Damage::clone` (deep). */
  clone(): Damage {
    const d = new Damage();
    d.unreadable = new Map(this.unreadable);
    d.lossy = new Map(this.lossy);
    d.unknown = this.unknown.map((u) => u.clone());
    d.elements = this.elements;
    d.cut = this.cut;
    d.holders = new Map(this.holders);
    d.attrsReset = this.attrsReset;
    d.attrFixes = new Map(this.attrFixes);
    d.nulRemoved = this.nulRemoved;
    d.oversizedTables = [...this.oversizedTables];
    return d;
  }

  /** `Damage == Damage` (derive `PartialEq`). */
  eq(o: Damage): boolean {
    return (
      mapsEq(this.unreadable, o.unreadable) &&
      mapsEq(this.lossy, o.lossy) &&
      this.unknown.length === o.unknown.length &&
      this.unknown.every((u, i) => u.eq(o.unknown[i] as UnknownElement)) &&
      this.elements === o.elements &&
      this.cut === o.cut &&
      mapsEq(this.holders, o.holders) &&
      this.attrsReset === o.attrsReset &&
      mapsEq(this.attrFixes, o.attrFixes) &&
      this.nulRemoved === o.nulRemoved &&
      this.oversizedTables.length === o.oversizedTables.length &&
      this.oversizedTables.every((t, i) => t === o.oversizedTables[i])
    );
  }

  /** serde's shape (snake_case fields, maps in key order, `None` as null). */
  toJSON(): JsonObject {
    return {
      unreadable: json.mapToJson(this.unreadable, str),
      lossy: json.mapToJson(this.lossy, str),
      unknown: this.unknown.map((u) => u.toJSON()),
      elements: this.elements,
      cut: this.cut ?? null,
      holders: json.mapToJson(this.holders, str),
      attrs_reset: this.attrsReset,
      attr_fixes: json.mapToJson(this.attrFixes, str),
      nul_removed: this.nulRemoved,
      oversized_tables: [...this.oversizedTables],
    };
  }
}

function str(v: string): string {
  return v;
}

function mapsEq(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v || !b.has(k)) return false;
  return true;
}

/** One element of an unknown node type. */
export class UnknownElement {
  /** The fields as given; `UnknownElement.new` builds one from what is stored (Rust `UnknownElement::new`). */
  constructor(
    public tag: string,
    /** Its stored `blockId`, when it carries one (blocks of a newer schema do). */
    public blockId: string | undefined,
    /** Yjs child indices from the page fragment down to the element (text runs count as children). */
    public path: number[],
    /** The nearest enclosing block that was read, if any. */
    public inBlock: string | undefined,
    /** `blockId`, else `<tag>@<path joined by '.'>`: a handle for reports and error hints. */
    public handle: string,
  ) {}

  /** Tag and id as stored, without U+0000 (Rust `UnknownElement::new`). */
  static new(tag: string, blockId: string | undefined, path: number[], inBlock: string | undefined): UnknownElement {
    const t = storable(tag);
    const b = blockId === undefined ? undefined : storable(blockId);
    const handle = b ?? pathHandle(t, path);
    return new UnknownElement(t, b, path, inBlock, handle);
  }

  clone(): UnknownElement {
    return new UnknownElement(this.tag, this.blockId, [...this.path], this.inBlock, this.handle);
  }

  eq(o: UnknownElement): boolean {
    return (
      this.tag === o.tag &&
      this.blockId === o.blockId &&
      this.path.length === o.path.length &&
      this.path.every((p, i) => p === o.path[i]) &&
      this.inBlock === o.inBlock &&
      this.handle === o.handle
    );
  }

  toJSON(): JsonObject {
    return {
      tag: this.tag,
      block_id: this.blockId ?? null,
      path: [...this.path],
      in_block: this.inBlock ?? null,
      handle: this.handle,
    };
  }
}

/** `s` without U+0000 (`strip_nul` with the count discarded). */
export function storable(s: string): string {
  return s.includes("\0") ? s.replaceAll("\0", "") : s;
}

/** `<tag>@<path joined by '.'>`: the handle of an element without a block id. */
export function pathHandle(tag: string, path: readonly number[]): string {
  return `${tag}@${path.join(".")}`;
}

/** Why a known element cannot be read as itself, if it cannot: `validate` would refuse it. */
export function unreadableReason(kind: string, attrs: JsonObject): string | undefined {
  const found = schema().node(kind);
  if (found === undefined) return undefined;
  const spec = found[1];
  const cleaned = cleanAttrs(spec.attrs, json.clone(attrs));
  if (kind === "embed") {
    const url = json.get(cleaned, "url");
    return url === undefined || url === null ? "`embed` without a valid `url`" : undefined;
  }
  const a = spec.missingRequired(cleaned);
  return a === undefined ? undefined : `\`${kind}\` without a valid ${attrNeeded(a)}`;
}

/** A block element (not an inline atom) that cannot be read as itself: `writeY` leaves it in place. */
export function isUnreadableBlock(n: Node): boolean {
  const inline = schema().node(n.type)?.[1].inline === true;
  return !inline && unreadableReason(n.type, n.attrs) !== undefined;
}
