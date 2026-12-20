// Assembles the result top-down. Each node uses content from the side that changed it, or current if neither did.
// Leaves come from one side as a whole. Children follow current's order, with agent-added or moved runs at anchors.
import * as json from "../json.ts";
import { Node } from "../model.ts";
import { repairChildrenAt } from "../repair.ts";
import { schema } from "../schema.ts";
import { MAX_DEPTH } from "../limits.ts";
import { type Conflicts, inCurrentPlace } from "./check.ts";
import { ConflictKind } from "./mod.ts";
import type { Side } from "./side.ts";
import { type Entry, ROOT } from "./tree.ts";

type Slot = { kind: "Cur"; index: number } | { kind: "Mine"; index: number };

/** A maximal run of children the agent added or moved, between its nearest unchanged children. */
interface Run {
  left: string | undefined;
  nodes: number[];
  right: string | undefined;
}

type At =
  | { kind: "Start" }
  | { kind: "After"; id: string }
  | { kind: "Before"; id: string }
  | { kind: "End" };

class Placed {
  start: number[] = [];
  end: number[] = [];
  after = new Map<string, number[]>();
  before = new Map<string, number[]>();

  put(at: At, nodes: readonly number[]): void {
    switch (at.kind) {
      case "Start":
        this.start.push(...nodes);
        break;
      case "End":
        this.end.push(...nodes);
        break;
      case "After":
        entry(this.after, at.id).push(...nodes);
        break;
      case "Before":
        entry(this.before, at.id).push(...nodes);
        break;
    }
  }
}

function entry(m: Map<string, number[]>, id: string): number[] {
  let v = m.get(id);
  if (v === undefined) {
    v = [];
    m.set(id, v);
  }
  return v;
}

export class Build {
  constructor(
    public m: Side,
    public c: Side,
    public seen: Set<string>,
    public out: Conflicts,
  ) {}

  root(): Node {
    const kids = this.kids(ROOT, ROOT, 1);
    return Node.element("doc", {}, fit("doc", kids, 1));
  }

  private node(mi: number | undefined, ci: number | undefined, depth: number): Node | undefined {
    const src = this.ownSource(mi, ci);
    if (src === undefined) return undefined;
    const [side, i] = src;
    const e = side.t.get(i);
    if (e === undefined) return undefined;
    const fresh = !this.seen.has(e.id);
    if (fresh) this.seen.add(e.id);
    if (!fresh || depth > MAX_DEPTH || tooDeep(e, depth)) {
      this.out.add(e.id, ConflictKind.BothChanged);
      return undefined;
    }
    if (e.leaf) return e.node.clone();
    const n = Node.element(e.node.type, json.clone(e.node.attrs), []);
    n.marks = e.node.marks.map((x) => x.clone());
    n.content = fit(n.type, this.kids(mi, ci, depth), depth);
    return n;
  }

  /** The agent's own content when it changed it, else current's. */
  private ownSource(mi: number | undefined, ci: number | undefined): [Side, number] | undefined {
    if (mi !== undefined && ci !== undefined) return this.m.ownAt(mi) ? [this.m, mi] : [this.c, ci];
    if (mi !== undefined) return [this.m, mi];
    if (ci !== undefined) return [this.c, ci];
    return undefined;
  }

  private kids(mi: number | undefined, ci: number | undefined, depth: number): Node[] {
    const { m, c } = this;
    const cur = ci === undefined ? [] : c.t.kids(ci).filter((k) => inCurrentPlace(m, c, k));
    const slots = this.place(mi, cur);
    const out: Node[] = [];
    for (const s of slots) {
      const n =
        s.kind === "Cur"
          ? this.node(m.t.id(c.t.idOf(s.index)), s.index, depth + 1)
          : this.node(s.index, c.t.id(m.t.idOf(s.index)), depth + 1);
      if (n !== undefined) out.push(n);
    }
    return out;
  }

  /**
   * Keeps current's child order. Places each agent run after its left anchor, or before its right anchor.
   * The parent's start and end act as anchors for first or last runs.
   * If both anchors are gone, reports `AnchorGone`.
   */
  private place(mi: number | undefined, cur: readonly number[]): Slot[] {
    const c = this.c;
    const here = new Set<string>(cur.map((k) => c.t.idOf(k)));
    const p = new Placed();
    for (const run of this.runs(mi)) {
      const at = anchor(run, here);
      if (at !== undefined) p.put(at, run.nodes);
      else for (const k of run.nodes) this.out.add(this.m.t.idOf(k), ConflictKind.AnchorGone);
    }
    const slots: Slot[] = p.start.map((k) => ({ kind: "Mine", index: k }));
    for (const k of cur) {
      const id = c.t.idOf(k);
      const before = p.before.get(id);
      p.before.delete(id);
      for (const x of before ?? []) slots.push({ kind: "Mine", index: x });
      slots.push({ kind: "Cur", index: k });
      const after = p.after.get(id);
      p.after.delete(id);
      for (const x of after ?? []) slots.push({ kind: "Mine", index: x });
    }
    for (const x of p.end) slots.push({ kind: "Mine", index: x });
    return slots;
  }

  private runs(mi: number | undefined): Run[] {
    const m = this.m;
    const out: Run[] = [];
    let run: Run = { left: undefined, nodes: [], right: undefined };
    for (const k of mi === undefined ? [] : m.t.kids(mi)) {
      if (!m.stays(k)) {
        run.nodes.push(k);
        continue;
      }
      const id = m.t.idOf(k);
      const done = run;
      run = { left: id, nodes: [], right: undefined };
      if (done.nodes.length > 0) out.push({ ...done, right: id });
    }
    if (run.nodes.length > 0) out.push(run);
    return out;
  }
}

function anchor(run: Run, here: ReadonlySet<string>): At | undefined {
  if (run.left === undefined) return { kind: "Start" };
  if (here.has(run.left)) return { kind: "After", id: run.left };
  if (run.right === undefined) return { kind: "End" };
  if (here.has(run.right)) return { kind: "Before", id: run.right };
  return undefined;
}

/** A leaf placed deeper than it was whose content would pass `MAX_DEPTH` there. */
function tooDeep(e: Entry, depth: number): boolean {
  return depth > e.depth && depth + height(e.node, MAX_DEPTH) > MAX_DEPTH + 1;
}

function height(n: Node, budget: number): number {
  if (budget === 0) return 1;
  let max = 0;
  for (const c of n.content) max = Math.max(max, height(c, budget - 1));
  return 1 + max;
}

/** Children that do not fit the parent's content expression (both sides deleted around them) are repaired. */
function fit(kind: string, kids: Node[], depth: number): Node[] {
  const s = schema();
  const types: number[] = [];
  let known = true;
  for (const k of kids) {
    const t = s.node(k.type);
    if (t === undefined) {
      known = false;
      break;
    }
    types.push(t[0]);
  }
  const spec = s.node(kind)?.[1].content;
  if (spec !== undefined && known && spec.matches(types)) return kids;
  return repairChildrenAt(kind, kids, depth + 1);
}
