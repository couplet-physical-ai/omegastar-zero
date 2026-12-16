// Block diff of two doc JSONs for version compare. Blocks pair by blockId (moves detected), others by content;
// matching containers recurse, changed textblocks get a word diff as `diffIns`/`diffDel` marks.
import { MAX_DEPTH, type JNode, type JMark } from "../static/render";

export type DiffKind = "added" | "removed" | "changed" | "moved";
/** A JNode whose `diff` is a DiffKind (set on added, removed, changed and moved nodes). */
export type DiffNode = JNode;

export interface DiffSummary {
  added: number;
  removed: number;
  changed: number;
  moved: number;
}

const WORD_DIFF = new Set(["paragraph", "heading", "decisionItem", "codeBlock", "mathBlock", "diagram"]);
const MAX_TOKENS = 1500;
const MAX_EDIT = 1000;

const idOf = (n: JNode): string | null => (typeof n.attrs?.blockId === "string" ? (n.attrs.blockId as string) : null);
const stable = (n: unknown): string => JSON.stringify(n, (k, v) => (k === "blockId" ? undefined : v));
const keyOf = (n: JNode): string => idOf(n) ?? `h:${stable(n)}`;

type Op = { op: "eq"; a: number; b: number } | { op: "del"; a: number } | { op: "ins"; b: number };
type PairedOp = Op | { op: "edit"; a: number; b: number };

/** Myers O((N+M)D) diff over keys; null when the edit distance is too large (caller replaces wholesale). */
export function myers(a: string[], b: string[], maxD = MAX_EDIT): Op[] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, maxD);
  const off = max + 1;
  let v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      const x = snake(a, b, (isDown(v, off, k, d) ? v[off + k + 1] : v[off + k - 1]! + 1)!, k);
      next[off + k] = x;
      if (x >= n && x - k >= m) return backtrack(trace, off, n, m, d);
    }
    v = next;
  }
  return null;
}

/** Whether diagonal `k` at distance `d` is reached by an insertion (down) rather than a deletion (right). */
function isDown(v: Int32Array, off: number, k: number, d: number): boolean {
  return k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!);
}

/** Follows equal keys along diagonal `k` from `x`; the furthest x reached. */
function snake(a: string[], b: string[], x: number, k: number): number {
  while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
  return x;
}

interface Cursor {
  x: number;
  y: number;
}

function backtrack(trace: Int32Array[], off: number, n: number, m: number, dEnd: number): Op[] {
  const ops: Op[] = [];
  const at: Cursor = { x: n, y: m };
  for (let d = dEnd; d > 0; d -= 1) stepBack(ops, trace[d]!, off, d, at);
  pushEqual(ops, at, 0, 0);
  return ops.toReversed();
}

/** One edit of the path, walked backwards: the diagonal run that ends at `at`, then the insert or delete. */
function stepBack(ops: Op[], v: Int32Array, off: number, d: number, at: Cursor): void {
  const k = at.x - at.y;
  const down = isDown(v, off, k, d);
  const pk = down ? k + 1 : k - 1;
  const px = v[off + pk];
  const py = px! - pk;
  if (down) {
    pushEqual(ops, at, px!, py + 1);
    ops.push({ op: "ins", b: --at.y });
  } else {
    pushEqual(ops, at, px! + 1, py);
    ops.push({ op: "del", a: --at.x });
  }
}

function pushEqual(ops: Op[], at: Cursor, x0: number, y0: number): void {
  while (at.x > x0 && at.y > y0) ops.push({ op: "eq", a: --at.x, b: --at.y });
}

interface Token {
  key: string;
  node: JNode;
}

/** Inline content → word/space/atom tokens, each carrying its marks. */
function tokens(content: JNode[]): Token[] {
  const out: Token[] = [];
  for (const n of content) {
    if (n.type !== "text") {
      out.push({ key: `@${stable(n)}`, node: n });
      continue;
    }
    for (const part of (n.text ?? "").match(/\s+|[\p{L}\p{N}_'-]+|[^\s\p{L}\p{N}_'-]/gu) ?? []) {
      out.push({ key: `${part}\u0000${JSON.stringify(n.marks ?? [])}`, node: { type: "text", text: part, marks: n.marks } });
    }
  }
  return out;
}

function withMark(n: JNode, type: string): JNode {
  return { ...n, marks: [...((n.marks ?? []) as JMark[]), { type }] };
}

function mergeText(nodes: JNode[]): JNode[] {
  const out: JNode[] = [];
  for (const n of nodes) {
    const prev = out[out.length - 1];
    if (prev && prev.type === "text" && n.type === "text" && JSON.stringify(prev.marks ?? []) === JSON.stringify(n.marks ?? [])) {
      out[out.length - 1] = { ...prev, text: (prev.text ?? "") + (n.text ?? "") };
    } else out.push(n);
  }
  return out;
}

/** Word diff of two textblocks' inline content; null when too big to diff. */
export function wordDiff(a: JNode[], b: JNode[]): JNode[] | null {
  const ta = tokens(a);
  const tb = tokens(b);
  if (ta.length + tb.length > MAX_TOKENS) return null;
  const ops = myers(ta.map((t) => t.key), tb.map((t) => t.key));
  if (!ops) return null;
  const out = ops.map((o) => (o.op === "eq" ? tb[o.b]!.node : o.op === "del" ? withMark(ta[o.a]!.node, "diffDel") : withMark(tb[o.b]!.node, "diffIns")));
  return mergeText(out);
}

interface Ctx {
  summary: DiffSummary;
}

function mark(n: JNode, kind: DiffKind, ctx: Ctx): DiffNode {
  ctx.summary[kind] += 1;
  return { ...n, diff: kind };
}

function changed(a: JNode, b: JNode, ctx: Ctx): DiffNode {
  if (a.type !== b.type) return mark(b, "changed", ctx);
  if (WORD_DIFF.has(b.type)) return textChanged(a, b, ctx);
  return hasContent(a) || hasContent(b) ? containerChanged(a, b, ctx) : mark(b, "changed", ctx);
}

const hasContent = (n: JNode): boolean => !!n.content?.length;

/** A textblock: its word diff, or the whole block marked changed when too big to diff. */
function textChanged(a: JNode, b: JNode, ctx: Ctx): DiffNode {
  const words = wordDiff(a.content ?? [], b.content ?? []);
  const out = mark(b, "changed", ctx);
  return words ? { ...out, content: words } : out;
}

/** A container recurses; it is itself changed only when its attributes differ. */
function containerChanged(a: JNode, b: JNode, ctx: Ctx): DiffNode {
  const kids = diffChildren(a.content ?? [], b.content ?? [], ctx);
  return stable(a.attrs ?? {}) !== stable(b.attrs ?? {}) ? { ...mark(b, "changed", ctx), content: kids } : { ...b, content: kids };
}

/** Pair adjacent del+ins of the same type without ids: an edit in place, not remove + add. */
function pairEdits(ops: Op[], a: JNode[], b: JNode[]): PairedOp[] {
  const out: PairedOp[] = [];
  for (let i = 0; i < ops.length; i += 1) {
    const o = ops[i];
    const nx = ops[i + 1];
    if (o!.op === "del" && nx?.op === "ins" && a[o!.a]!.type === b[nx.b]!.type && !idOf(a[o!.a]!) && !idOf(b[nx.b]!)) {
      out.push({ op: "edit", a: o!.a, b: nx.b });
      i += 1;
    } else out.push(o!);
  }
  return out;
}

/** One sibling list being diffed: both sides, the ids inserted in `b` and the `a` nodes by id. */
interface Lists {
  a: JNode[];
  b: JNode[];
  ctx: Ctx;
  insertedIds: Set<string>;
  byId: Map<string | null, JNode>;
}

export function diffChildren(a: JNode[], b: JNode[], ctx: Ctx): DiffNode[] {
  const ops = myers(a.map(keyOf), b.map(keyOf));
  if (!ops) return [...a.map((n) => mark(n, "removed", ctx)), ...b.map((n) => mark(n, "added", ctx))];
  const insertedIds = new Set(ops.flatMap((o) => (o.op === "ins" && idOf(b[o.b]!) ? [idOf(b[o.b]!)!] : [])));
  const lists: Lists = { a, b, ctx, insertedIds, byId: new Map(a.map((n) => [idOf(n), n] as const)) };
  const out: DiffNode[] = [];
  for (const o of pairEdits(ops, a, b)) {
    const node = emit(o, lists);
    if (node) out.push(node);
  }
  return out;
}

/** The node one op contributes; null for a removed block that reappears elsewhere (shown once, as moved). */
function emit(o: PairedOp, l: Lists): DiffNode | null {
  if (o.op === "eq") return stable(l.a[o.a]) === stable(l.b[o.b]) ? l.b[o.b]! : changed(l.a[o.a]!, l.b[o.b]!, l.ctx);
  if (o.op === "edit") return changed(l.a[o.a]!, l.b[o.b]!, l.ctx);
  if (o.op === "del") return l.insertedIds.has(idOf(l.a[o.a]!) ?? "\u0000") ? null : mark(l.a[o.a]!, "removed", l.ctx);
  return inserted(l.b[o.b]!, l);
}

/** An inserted block: added, or moved (and maybe changed) when its blockId was in `a`. */
function inserted(n: JNode, l: Lists): DiffNode {
  const id = idOf(n);
  const old = id ? l.byId.get(id) : undefined;
  if (!old) return mark(n, "added", l.ctx);
  return stable(old) === stable(n) ? mark(n, "moved", l.ctx) : { ...changed(old, n, l.ctx), diff: "moved" };
}

/** `n` (at `depth`) without the nodes below MAX_DEPTH, where the renderer paints TOO_DEEP_TEXT anyway: the diff's
 * recursion and JSON.stringify never meet a peer's 20000-deep nesting. The same object when nothing is cut. */
export function clipDeep(n: JNode, depth: number): JNode {
  if (depth > MAX_DEPTH) return { type: "tooDeep" };
  if (!Array.isArray(n?.content) || !n.content.length) return n;
  const kids = n.content.map((c) => clipDeep(c, depth + 1));
  return kids.every((k, i) => k === n.content![i]) ? n : { ...n, content: kids };
}

const clipped = (doc: JNode): JNode[] => (doc.content ?? []).map((c) => clipDeep(c, 0));

/** The merged document to render, plus counts. */
export function diffDocs(before: JNode, after: JNode): { doc: DiffNode; summary: DiffSummary } {
  const ctx: Ctx = { summary: { added: 0, removed: 0, changed: 0, moved: 0 } };
  const content = diffChildren(clipped(before), clipped(after), ctx);
  return { doc: { ...after, content }, summary: ctx.summary };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
