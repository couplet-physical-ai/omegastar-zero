// Random edit sets for the two sides of a rebase. Each side tracks deleted or moved subtrees (`del`).
// It also tracks blocks changed in place (`own`) and the blocks anchoring its inserts.
import type { Json } from "../../index.ts";
import * as json from "../../json.ts";
import { Rng } from "../docgen/mod.ts";
import { type Op, newChild } from "./edits.ts";
import { type Block, type Inventory, TEXT } from "./inventory.ts";

export class Touch {
  del = new Set<string>();
  own = new Set<string>();
  anchor = new Set<string>();

  static default(): Touch {
    return new Touch();
  }

  any(ids: readonly string[]): boolean {
    return ids.some((i) => this.del.has(i) || this.own.has(i) || this.anchor.has(i));
  }

  clone(): Touch {
    const t = new Touch();
    t.del = new Set(this.del);
    t.own = new Set(this.own);
    t.anchor = new Set(this.anchor);
    return t;
  }
}

export class Side {
  ops: Op[] = [];
  touch = new Touch();
  private next = 0;

  constructor(public name: string) {}

  /** `o`'s touches minus `ids`: the second edit of an overlapping pair checks everything but its own target. */
  static without(o: Side, ids: readonly string[]): Side {
    const s = new Side(o.name);
    s.touch = o.touch.clone();
    for (const i of ids) {
      s.touch.del.delete(i);
      s.touch.own.delete(i);
    }
    return s;
  }

  touchAny(ids: readonly string[]): boolean {
    return this.touch.any(ids);
  }

  fresh(): string {
    this.next += 1;
    return `${this.name}new${String(this.next).padStart(4, "0")}`;
  }
}

/** A Rust `Option<()>` step: `undefined` is `None`. */
type Step = true | undefined;

export class Gen {
  inv: Inventory;
  r: Rng;
  /** Base children removed (deleted or moved away) per parent key, by either side. */
  private removed = new Map<string, number>();

  constructor(inv: Inventory, seed: bigint) {
    this.inv = inv;
    this.r = new Rng(seed);
  }

  /** Up to `n` random edits for `s` that keep clear of everything `o` touched. */
  side(s: Side, o: Side, n: number): void {
    for (let iter = 0; iter < n * 4; iter++) {
      if (s.ops.length >= n) return;
      const k = this.r.below(5);
      const b = k === 3 ? this.pickParent() : this.pickBlock();
      if (b === undefined) return;
      switch (k) {
        case 0:
          this.text(s, o, b);
          break;
        case 1:
          this.attr(s, o, b, 1);
          break;
        case 2:
          this.delete(s, o, b);
          break;
        case 3:
          this.insert(s, o, b);
          break;
        default:
          this.relocate(s, o, b);
      }
    }
  }

  private pickBlock(): Block | undefined {
    if (this.inv.blocks.length === 0) return undefined;
    return (this.inv.blocks[this.r.below(this.inv.blocks.length)] as Block).clone();
  }

  private pickParent(): Block | undefined {
    const ps = this.inv.parents;
    if (ps.length === 0) return undefined;
    return (ps[this.r.below(ps.length)] as Block).clone();
  }

  text(s: Side, o: Side, b: Block): Step {
    const editable = TEXT.includes(b.kind) || (b.kind === "table" && b.hasPara);
    const free = !o.touch.del.has(b.id) && !o.touch.own.has(b.id) && !s.touch.del.has(b.id);
    if (!(editable && free && !s.touch.own.has(b.id))) return undefined;
    const text = `${s.name} edit ${this.r.below(1000)}`;
    s.ops.push({ kind: "Text", id: b.id, text });
    s.touch.own.add(b.id);
    for (const i of b.inner) s.touch.own.add(i);
    return true;
  }

  /** `turn` picks the new value (two sides with different turns never set the same one). */
  attr(s: Side, o: Side, b: Block, turn: number): Step {
    const free = !o.touch.del.has(b.id) && !o.touch.own.has(b.id) && !s.touch.del.has(b.id);
    if (!(free && !s.touch.own.has(b.id))) return undefined;
    const next = nextAttr(b, turn);
    if (next === undefined) return undefined;
    const [key, value] = next;
    s.ops.push({ kind: "Attr", id: b.id, key, value });
    s.touch.own.add(b.id);
    return true;
  }

  private removable(s: Side, o: Side, b: Block): Step {
    const left = Math.max(0, b.siblings - (this.removed.get(b.parentKey()) ?? 0));
    return b.removable && left > 1 && !o.touch.any(b.subtree) && !s.touch.any(b.subtree) ? true : undefined;
  }

  delete(s: Side, o: Side, b: Block): Step {
    if (this.removable(s, o, b) === undefined) return undefined;
    this.removed.set(b.parentKey(), (this.removed.get(b.parentKey()) ?? 0) + 1);
    s.ops.push({ kind: "Delete", id: b.id });
    for (const i of b.subtree) s.touch.del.add(i);
    return true;
  }

  /**
   * A stable anchor in `parent` (a child neither side removes), or its start when that may hold a paragraph.
   * `undefined` is `None`, `null` is `Some(None)`.
   */
  private anchor(s: Side, o: Side, parent: Block): string | null | undefined {
    const ok = (id: string): boolean => !s.touch.del.has(id) && !o.touch.del.has(id);
    const kids = parent.kids.filter((k) => ok(k));
    if (!parent.isItem && (kids.length === 0 || this.r.chance(25))) {
      return ok(parent.id) ? null : undefined;
    }
    return kids[this.r.below(Math.max(kids.length, 1))];
  }

  insert(s: Side, o: Side, parent: Block): Step {
    if (!(parent.holdsFlow || parent.listItem !== undefined)) return undefined;
    const after = this.anchor(s, o, parent);
    if (after === undefined) return undefined;
    const id = s.fresh();
    const node = newChild(parent.kind, id, `${s.name} insert`);
    s.touch.anchor.add(after ?? parent.id);
    s.ops.push({ kind: "Insert", parent: parent.key(), after: after ?? undefined, node });
    return true;
  }

  /** Moves `b` (a flow block) into another flow parent, never into itself. */
  relocate(s: Side, o: Side, b: Block): Step {
    if (!b.flow) return undefined;
    const targets = this.inv.parents
      .filter((p) => p.holdsFlow && p.key() !== b.parent && !b.subtree.includes(p.id))
      .filter((p) => b.kind !== "columns" || p.id === "");
    const picked = targets[this.r.below(Math.max(targets.length, 1))];
    if (picked === undefined) return undefined;
    const p = picked.clone();
    if (this.removable(s, o, b) === undefined) return undefined;
    const after = this.anchor(s, o, p);
    if (after === undefined) return undefined;
    this.removed.set(b.parentKey(), (this.removed.get(b.parentKey()) ?? 0) + 1);
    s.touch.anchor.add(after ?? p.id);
    for (const i of b.subtree) s.touch.del.add(i);
    s.ops.push({ kind: "Move", id: b.id, parent: p.key(), after: after ?? undefined });
    return true;
  }
}

/** A different value for one of `b`'s attrs, by `turn`. */
function nextAttr(b: Block, turn: number): [string, Json] | undefined {
  const a = b.attrs;
  const int = (k: string): number => json.asI64(json.get(a, k)) ?? 0;
  const pick = (vals: readonly string[], k: string): Json => {
    const at = vals.findIndex((v) => json.asStr(json.get(a, k)) === v);
    const i = at < 0 ? 0 : at;
    return vals[(i + turn) % vals.length] as string;
  };
  switch (b.kind) {
    case "heading":
      return ["level", ((int("level") - 1 + turn) % 6) + 1];
    case "taskItem":
      return ["checked", !(json.asBool(json.get(a, "checked")) ?? false)];
    case "panel":
      return ["kind", pick(["info", "note", "tip", "warning", "error", "success"], "kind")];
    case "orderedList":
      return ["start", int("start") + turn];
    case "decisionItem":
      return ["state", pick(["decided", "undecided"], "state")];
    case "codeBlock":
      return ["language", `lang${turn}`];
    case "image":
      return ["alt", `alt ${turn}`];
    default:
      return undefined;
  }
}
