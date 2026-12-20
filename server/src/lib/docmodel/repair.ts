// Lenient normalization of any node tree (Yjs, markdown, HTML) into a valid `Doc`. Depth counts like
// `validate` (doc = 1): a node at `MAX_DEPTH` has no children, and one that needs them is dropped.
import type { ContentExpr, MatchState } from "./content.ts";
import { IdFiller } from "./ids.ts";
import * as json from "./json.ts";
import type { JsonObject } from "./json.ts";
import { Doc, Mark, Node } from "./model.ts";
import { dedupeMarks, fixup, mergeTextOwned } from "./norm.ts";
import { schema } from "./schema.ts";
import type { NodeSpec, Schema } from "./schema.ts";
import { MAX_DEPTH } from "./limits.ts";
import { cleanAttrsNoted } from "./repair/clean.ts";
import { fillableAt } from "./repair/fill.ts";
import { prune } from "./repair/full.ts";
import { codeText, defaultAttrs, embedOrCard, requiredFallback, stripMarks, unwrapOrText } from "./repair/parts.ts";
import { Entry, Fixes, Found, stripNul } from "./repair/tally.ts";
import type { Count } from "./repair/tally.ts";

export { cleanAttrs } from "./repair/clean.ts";
export { repairFull } from "./repair/full.ts";
export { defaultAttrs } from "./repair/parts.ts";
export { Fixes, stripNul } from "./repair/tally.ts";

/** Repairs any tree into a valid document (never fails). Consumes `root` (it may be changed in place). */
export function repair(root: Node): Doc {
  return repairWith(root, NewIds.Random);
}

/** How repair ids the nodes it creates (Rust `flag!` enum). */
export type NewIds = "Deterministic" | "Random";
export const NewIds = {
  Deterministic: "Deterministic",
  Random: "Random",
  /** `From<bool>`: `true` is `Deterministic`. */
  from(b: boolean): NewIds {
    return b ? "Deterministic" : "Random";
  },
} as const;

/** `repair` with deterministic ids for nodes it has to create (so re-reading the same Yjs doc is stable). */
export function repairWith(root: Node, deterministic: NewIds): Doc {
  return repairCounted(root, deterministic)[0];
}

/** `repairWith` plus what it changed in place: attr values clamped or reset and U+0000 removed, by block id. */
export function repairCounted(root: Node, deterministic: NewIds): [Doc, Fixes] {
  const cut = prune(root);
  const s = schema();
  const top = s.topName();
  const content = root.type === top ? root.content : [root];
  const doc = new Node(top);
  const r = new Repairer(s);
  doc.content = r.children(top, content, 2) ?? [];
  const filler = IdFiller.default();
  filler.deterministic = deterministic === NewIds.Deterministic;
  filler.fill(s, doc);
  const fixes = r.fixes;
  fixes.cut = cut ?? fixes.cut;
  return [new Doc(doc), fixes];
}

/** Repairs children destined for a `parent` node whose children sit at `depth`, without filling ids. */
export function repairChildrenAt(parent: string, content: Node[], depth: number): Node[] {
  return new Repairer(schema()).children(parent, content, depth) ?? [];
}

/** `repairChildrenAt` keeping U+0000 in text, so a Yjs text run and its read count the same units (writes). */
export function repairChildrenRaw(parent: string, content: Node[], depth: number): Node[] {
  const r = new Repairer(schema());
  r.keepNul = true;
  return r.children(parent, content, depth) ?? [];
}

/**
 * Normalizes `n` at `depth` without fitting it to a parent. Usually returns one node, or none if the node cannot be
 * valid. An inline atom missing a required attr becomes its text.
 */
export function normalizeNode(n: Node, depth: number): Node[] {
  return new Repairer(schema()).node(n, depth);
}

/** What fitting a parent's content did with one input child (default: `Lost`). */
export type Fate =
  /** Dropped or unwrapped: the child is not in the result as itself. */
  | { kind: "Lost" }
  /** In the result unchanged, at the same level, at this index of the fitted content. */
  | { kind: "Kept"; index: number }
  /** Moved into a wrapper the fit created. */
  | { kind: "Wrapped" };
export const Fate = {
  Lost: { kind: "Lost" } as Fate,
  Wrapped: { kind: "Wrapped" } as Fate,
  Kept: (index: number): Fate => ({ kind: "Kept", index }),
  default: (): Fate => ({ kind: "Lost" }),
  eq: (a: Fate, b: Fate): boolean =>
    a.kind === b.kind && (a.kind !== "Kept" || (b.kind === "Kept" && a.index === b.index)),
};

/**
 * Fits already normalized children (`[node, index of the input it came from]`) into `parent` at `depth`;
 * returns the content and, per input index (`inputs` of them), what became of it.
 */
export function fitTracked(parent: string, kids: [Node, number][], inputs: number, depth: number): [Node[], Fate[]] {
  const s = schema();
  const fates: Fate[] = Array.from({ length: inputs }, () => Fate.Lost);
  const found = s.node(parent);
  if (found === undefined) return [[], fates];
  const tagged: Tagged[] = kids.map(([n, i]) => [n, i]);
  const out = new Repairer(s).fit(found[1], tagged, depth, fates) ?? [];
  return [out, fates];
}

type Tagged = [Node, number | undefined];

/** Node type name → index, as `Schema.node` resolves it, per schema (lookups without a tuple per call). */
const NODE_INDEX = new WeakMap<Schema, Map<string, number>>();

function nodeIndex(s: Schema): Map<string, number> {
  let m = NODE_INDEX.get(s);
  if (m === undefined) {
    const built = new Map<string, number>();
    s.nodes.forEach((n, i) => built.set(n.name, i));
    NODE_INDEX.set(s, built);
    m = built;
  }
  return m;
}

/** True when the object has an own enumerable key (`!map.is_empty()`), without listing the keys. */
function hasKeys(o: JsonObject): boolean {
  for (const k in o) if (Object.hasOwn(o, k)) return true;
  return false;
}

/**
 * The fit's queue (`VecDeque`): the input children from `at` on, after a stack of nodes pushed to the front (front
 * last). Pushed nodes carry no origin.
 */
class Queue {
  at = 0;
  front: Node[] = [];

  constructor(
    readonly kids: readonly Node[],
    readonly origins: readonly (number | undefined)[] | undefined,
  ) {}

  /** The front node, if any (`front()`). */
  peek(): Node | undefined {
    const f = this.front;
    return f.length > 0 ? f[f.length - 1] : this.kids[this.at];
  }

  /** The origin of the front node (call before `pop`). */
  origin(): number | undefined {
    if (this.front.length > 0) return undefined;
    return this.origins?.[this.at];
  }

  pop(): Node | undefined {
    const f = this.front;
    if (f.length > 0) return f.pop();
    const n = this.kids[this.at];
    if (n !== undefined) this.at += 1;
    return n;
  }
}

class Repairer {
  /** What cleaning changed in place (only the Yjs read reports it). */
  fixes = new Fixes();
  keepNul = false;
  private readonly index: Map<string, number>;

  constructor(readonly s: Schema) {
    this.index = nodeIndex(s);
  }

  /** `Schema.node(name)?.1` without the tuple. */
  private spec(name: string): NodeSpec | undefined {
    const i = this.index.get(name);
    return i === undefined ? undefined : this.s.nodes[i];
  }

  /** Normalizes one node at `depth`; an empty result drops it, several splice unwrapped children. */
  node(n: Node, depth: number): Node[] {
    const out: Node[] = [];
    this.nodeInto(n, depth, out);
    return out;
  }

  /** `node`, appending the result to `out`. */
  private nodeInto(n: Node, depth: number, out: Node[]): void {
    const spec = this.spec(n.type);
    if (spec === undefined) {
      if (depth >= 2 * MAX_DEPTH) return;
      for (const c of n.content) this.nodeInto(c, depth + 1, out);
      return;
    }
    if (spec.isText()) {
      this.textInto(n, out);
      return;
    }
    if (n.type === "embed") {
      for (const x of this.embed(n)) out.push(x);
      return;
    }
    this.elementInto(n, spec, depth, out);
  }

  /** A known non-text node: attrs and marks cleaned, content fitted; its changes count only when it is kept. */
  element(n: Node, spec: NodeSpec, depth: number): Node[] {
    const out: Node[] = [];
    this.elementInto(n, spec, depth, out);
    return out;
  }

  private elementInto(n: Node, spec: NodeSpec, depth: number, out: Node[]): void {
    const found = new Found();
    n.attrs = cleanAttrsNoted(spec.attrs, n.attrs, found);
    if (spec.inline) n.marks = this.cleanMarks(n.marks, found);
    else if (n.marks.length > 0) n.marks = [];
    n.text = undefined;
    const own = n.blockId();
    const entered = this.fixes.enter(own);
    const kids = n.content;
    const content = this.content(spec, kids, depth);
    this.fixes.leave(Entry.from(entered));
    if (content === undefined) {
      n.content = [];
      return;
    }
    n.content = content;
    fixup(n);
    if (spec.missingRequired(n.attrs) !== undefined) {
      this.fixes.nul(found.nul);
      for (const x of requiredFallback(spec, n)) out.push(x);
      return;
    }
    this.fixes.commit(own, found);
    out.push(n);
  }

  embed(n: Node): Node[] {
    const own = n.blockId();
    const found = new Found();
    const out = embedOrCard(n, found);
    if (out[0]?.type === "embed") this.fixes.commit(own, found);
    return out;
  }

  /** A node's content at `depth`; `undefined` when no valid content exists there (nothing fits under `MAX_DEPTH`). */
  content(spec: NodeSpec, kids: Node[], depth: number): Node[] | undefined {
    const expr = spec.content;
    if (expr === undefined) return [];
    if (depth >= MAX_DEPTH) {
      if (kids.some((k) => k.plainText() !== "")) this.fixes.lostText();
      return expr.allowsEmpty() ? [] : undefined;
    }
    return this.children(spec.name, kids, depth + 1);
  }

  /** A text node without U+0000 (PostgreSQL cannot store it); its changes count under the enclosing block. */
  text(n: Node): Node[] {
    const out: Node[] = [];
    this.textInto(n, out);
    return out;
  }

  /**
   * `text`, appending to `out`. Rust builds `Node::text(t, marks)` from the consumed node; this turns the node itself
   * into that (empty attrs and content, the cleaned text and marks).
   */
  private textInto(n: Node, out: Node[]): void {
    let t = n.text ?? "";
    n.text = undefined;
    const nul = !this.keepNul && t.includes("\0");
    let marks = n.marks;
    if (nul || marks.length > 0) {
      const found = new Found();
      if (nul) {
        const removed: Count = { value: 0 };
        t = stripNul(t, removed);
        found.nul += removed.value;
      }
      marks = this.cleanMarks(marks, found);
      this.fixes.commit(undefined, found);
    }
    if (t === "") return;
    n.text = t;
    n.marks = marks;
    if (hasKeys(n.attrs)) n.attrs = {};
    if (n.content.length > 0) n.content = [];
    out.push(n);
  }

  cleanMarks(marks: Mark[], found: Found): Mark[] {
    if (marks.length === 0) return marks;
    const kept: Mark[] = [];
    for (const m of marks) {
      const ms = this.s.mark(m.type);
      if (ms === undefined) continue;
      const attrs = cleanAttrsNoted(ms[1].attrs, m.attrs, found);
      const href = json.get(attrs, "href");
      const deadLink = m.type === "link" && (href === undefined || href === null);
      if (!deadLink) kept.push(new Mark(m.type, attrs));
    }
    return dedupeMarks(this.s, kept);
  }

  /** Repairs the children (at `depth`) of a `parent` node so they match its content expression. */
  children(parent: string, kids: Node[], depth: number): Node[] | undefined {
    const pspec = this.spec(parent);
    if (pspec === undefined) return undefined;
    let flat: Node[] = [];
    for (const k of kids) this.nodeInto(k, depth, flat);
    if (pspec.code) flat = codeText(flat);
    const fitted = this.fitNodes(pspec, mergeTextOwned(flat), undefined, depth, []);
    if (fitted === undefined) return undefined;
    return mergeTextOwned(stripMarks(this.s, pspec, fitted));
  }

  /** Greedy fit against the content NFA: keep, wrap, unwrap, or drop each child; then fill the end. */
  fit(pspec: NodeSpec, kids: Tagged[], depth: number, fates: Fate[]): Node[] | undefined {
    const nodes = kids.map(([n]) => n);
    const origins = kids.map(([, o]) => o);
    return this.fitNodes(pspec, nodes, origins, depth, fates);
  }

  /** `fit` over the children and (when tracked) the input index each came from. */
  private fitNodes(
    pspec: NodeSpec,
    kids: readonly Node[],
    origins: readonly (number | undefined)[] | undefined,
    depth: number,
    fates: Fate[],
  ): Node[] | undefined {
    const expr = pspec.content;
    if (expr === undefined) return undefined;
    let st = expr.start();
    const out: Node[] = [];
    const queue = new Queue(kids, origins);
    for (;;) {
      const origin = queue.origin();
      const k = queue.pop();
      if (k === undefined) break;
      const t = this.typeOf(k);
      const next = t === undefined ? undefined : expr.step(st, t);
      if (next !== undefined) {
        st = next;
        if (origin !== undefined) mark(fates, origin, Fate.Kept(out.length));
        out.push(k);
        continue;
      }
      const wrapped = this.wrap(expr, st, k, origin, queue, depth, fates);
      if (wrapped !== undefined) {
        st = wrapped[1];
        out.push(wrapped[0]);
        continue;
      }
      const parts = this.unwrapNoted(k, depth);
      for (let i = parts.length - 1; i >= 0; i--) queue.front.push(parts[i] as Node);
    }
    if (!expr.accepts(st)) {
      const fill = expr.fillEnd(st, (x: number) => fillableAt(x, depth));
      if (fill === undefined) return undefined;
      for (const t of fill) out.push(this.create(t, depth));
    }
    return out;
  }

  /** `unwrapOrText`, noting text it drops at `MAX_DEPTH` (nothing can wrap it there) as a cut. */
  unwrapNoted(k: Node, depth: number): Node[] {
    const hadText = depth >= MAX_DEPTH && k.plainText() !== "";
    const parts = unwrapOrText(k, this.s);
    if (hadText && parts.length === 0) this.fixes.lostText();
    return parts;
  }

  typeOf(n: Node): number | undefined {
    return this.index.get(n.type);
  }

  /**
   * Wraps `first` with following inline siblings in the first allowed wrapper.
   * `rest` is the queue after `first`.
   * If no wrapper fits, returns `undefined` before content repair and leaves `first` untouched.
   */
  wrap(
    expr: ContentExpr,
    st: MatchState,
    first: Node,
    firstOrigin: number | undefined,
    rest: Queue,
    depth: number,
    fates: Fate[],
  ): [Node, MatchState] | undefined {
    const t = this.typeOf(first);
    if (t === undefined) return undefined;
    if (depth >= MAX_DEPTH) return undefined;
    const tspec = this.s.nodes[t];
    if (tspec === undefined) return undefined;
    const inline = tspec.inline;
    const w = expr.allowedTypes(st).find((x: number) => this.wraps(x, t, depth));
    if (w === undefined) return undefined;
    const wspec = this.s.nodes[w];
    if (wspec === undefined) return undefined;
    const nodes: Node[] = [first];
    mark(fates, firstOrigin, Fate.Wrapped);
    if (inline) {
      for (;;) {
        const front = rest.peek();
        if (front === undefined) break;
        const x = this.typeOf(front);
        if (x === undefined || this.s.nodes[x]?.inline !== true) break;
        mark(fates, rest.origin(), Fate.Wrapped);
        nodes.push(rest.pop() as Node);
      }
    }
    const node = new Node(wspec.name, defaultAttrs(wspec));
    const content = this.children(wspec.name, nodes, depth + 1);
    node.content = content ?? this.create(w, depth).content;
    const next = expr.step(st, w);
    if (next === undefined) return undefined;
    return [node, next];
  }
  /** True when a `w` created at `depth` can take a first child of type `t`. */
  wraps(w: number, t: number, depth: number): boolean {
    const wspec = this.s.nodes[w];
    if (wspec === undefined) return false;
    const c = wspec.content;
    const takes = c !== undefined && c.step(c.start(), t) !== undefined;
    return takes && fillableAt(w, depth);
  }

  /** A default node of type `t` at `depth` with its required content filled. */
  create(t: number, depth: number): Node {
    const spec = this.s.nodes[t];
    if (spec === undefined) return new Node();
    const n = new Node(spec.name, defaultAttrs(spec));
    const c = spec.content;
    if (c !== undefined && depth < MAX_DEPTH) {
      const fill = c.fillEnd(c.start(), (x: number) => fillableAt(x, depth + 1)) ?? [];
      n.content = fill.map((x: number) => this.create(x, depth + 1));
    }
    return n;
  }
}

function mark(fates: Fate[], origin: number | undefined, fate: Fate): void {
  if (origin !== undefined && origin < fates.length) fates[origin] = fate;
}
