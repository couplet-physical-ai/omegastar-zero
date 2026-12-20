// Generated cases: a random page, a random agent edit set (mine) and a typist edit set (current). Disjoint sets
// rebase to the model "current with the agent's edits"; overlapping ones fail naming exactly the overlap.
// Rust's `Result<_, String>` functions throw an `Error` with the `Err` message here.
import { ConflictKind, type Doc, MarkdownOpts, type Node, fromMarkdownOnto, toMarkdownWith } from "../../index.ts";
import { cmpStr } from "../../json.ts";
import * as docgen from "../docgen/mod.ts";
import { Gen, Side } from "./editgen.ts";
import { type Op, edited, opsDebug } from "./edits.ts";
import { type Block, Inventory, isContainer } from "./inventory.ts";
import { conflictDebug, rebase } from "./hand.ts";
import { Page } from "./ydoc.ts";

export class Case {
  constructor(
    public base: Doc,
    public page: Page,
    public g: Gen,
    public agent: Side,
    public typist: Side,
  ) {}
}

/** `u64::rotate_left`. */
function rotl64(x: bigint, n: bigint): bigint {
  const v = BigInt.asUintN(64, x);
  return BigInt.asUintN(64, (v << n) | (v >> (64n - n)));
}

/** `format!("{k:?}")`: the Rust variant name of a conflict kind. */
export function kindDebug(k: ConflictKind): string {
  for (const [name, v] of Object.entries(ConflictKind)) if (v === k) return name;
  return k;
}

/** `Option<Node> == Option<Node>`. */
function same(a: Node | undefined, b: Node | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.eq(b);
}

/** The base page read back from Yjs, with `n` edits per side kept clear of each other. */
export function caseOf(seed: bigint, n: number): Case {
  const page = Page.load(docgen.doc(seed));
  const base = page.read();
  const [agent, typist] = [new Side("agent"), new Side("typist")];
  const g = new Gen(new Inventory(base), rotl64(seed, 17n) ^ 0x5bd1e995n);
  for (let i = 0; i < n; i++) {
    const [t, a] = [typist.ops.length + 1, agent.ops.length + 1];
    g.side(typist, agent, t);
    g.side(agent, typist, a);
  }
  return new Case(base, page, g, agent, typist);
}

/** Writes the typist's edits into the page and returns current as read back. */
function typeInto(c: Case): Doc {
  c.page.write(edited(c.base, c.typist.ops));
  return c.page.read();
}

/** Disjoint sets: two-way identity, the model result, untouched blocks keep their Yjs items, the write reads back. */
export function disjoint(seed: bigint): Case {
  const c = caseOf(seed, 4);
  const mine = edited(c.base, c.agent.ops);
  const two = rebase(c.base, mine, c.base);
  if (!("ok" in two && two.ok.eq(mine))) {
    throw new Error(`base == current must give mine: ${opsDebug(c.agent.ops)}`);
  }
  const current = typeInto(c);
  const expected = edited(current, c.agent.ops);
  const r = rebase(c.base, mine, current);
  if ("err" in r) {
    throw new Error(`${conflictDebug(r.err)}\nagent ${opsDebug(c.agent.ops)}\ntypist ${opsDebug(c.typist.ops)}`);
  }
  const got = r.ok;
  if (!got.eq(expected)) {
    throw new Error(
      `result != model\nagent ${opsDebug(c.agent.ops)}\ntypist ${opsDebug(c.typist.ops)}\ngot ${JSON.stringify(
        got.toJson(),
      )}\nwant ${JSON.stringify(expected.toJson())}`,
    );
  }
  keepsItems(c, got);
  return c;
}

function keepsItems(c: Case, got: Doc): void {
  const before = c.page.items();
  c.page.write(got);
  const after = c.page.items();
  const touched = (id: string): boolean => c.agent.touch.own.has(id) || c.agent.touch.del.has(id);
  for (const [id, item] of before) {
    if (touched(id)) continue;
    if (after.get(id) !== item) {
      throw new Error(`untouched ${id} lost its Yjs items\nagent ${opsDebug(c.agent.ops)}`);
    }
  }
  if (!c.page.read().eq(got)) throw new Error("the written result does not read back");
}

/** One overlapping pair on `b`: the agent's edit, then the typist's, with the conflict it must give. */
function pair(c: Case, b: Block, k: number): ConflictKind | undefined {
  const [g, a, t] = [c.g, c.agent, c.typist];
  const w = (): Side => Side.without(a, b.subtree);
  let done: true | undefined;
  switch (k) {
    case 0:
      done = g.text(a, t, b) && g.text(t, w(), b);
      break;
    case 1:
      done = g.attr(a, t, b, 1) && g.attr(t, w(), b, 2);
      break;
    case 2:
      done = g.text(a, t, b) && g.delete(t, w(), b);
      break;
    case 3:
      done = g.delete(a, t, b) && g.text(t, w(), b);
      break;
    case 4:
      done = g.relocate(a, t, b) && g.delete(t, w(), b);
      break;
    default:
      done = g.delete(a, t, b) && g.relocate(t, w(), b);
  }
  if (done === undefined) return undefined;
  if (k === 0 || k === 1) return ConflictKind.BothChanged;
  if (k === 2 || k === 4) return ConflictKind.ChangedDeleted;
  return ConflictKind.DeletedChanged;
}

/**
 * A block neither side touched (nor anything inside it), for a pair; booleans and two-value enums excluded
 * from attr pairs (both sides would set the same value).
 */
function freshTarget(c: Case, k: number): Block | undefined {
  const [a, t] = [c.agent, c.typist];
  const cands = c.g.inv.blocks
    .filter((b) => !a.touchAny(b.subtree) && !t.touchAny(b.subtree))
    .filter((b) => k !== 1 || !(b.kind === "taskItem" || b.kind === "decisionItem"))
    .map((b) => b.clone());
  const i = c.g.r.below(Math.max(cands.length, 1));
  return cands[i];
}

function pairsDebug(v: readonly [string, ConflictKind][]): string {
  return `[${v.map(([id, k]) => `(${JSON.stringify(id)}, ${kindDebug(k)})`).join(", ")}]`;
}

/** Overlapping sets: the rebase fails and names exactly the overlapping blocks, each with its kind. */
export function overlap(seed: bigint): [string, ConflictKind][] {
  const c = caseOf(seed, 3);
  const want: [string, ConflictKind][] = [];
  for (let iter = 0; iter < 12; iter++) {
    const k = c.g.r.below(6);
    const b = freshTarget(c, k);
    if (b === undefined) break;
    const kind = pair(c, b, k);
    if (kind !== undefined) want.push([b.id, kind]);
    if (want.length >= 2) break;
  }
  if (want.length === 0) return want;
  const mine = edited(c.base, c.agent.ops);
  const current = typeInto(c);
  const r = rebase(c.base, mine, current);
  if ("ok" in r) {
    throw new Error(
      `no conflict, want ${pairsDebug(want)}\nagent ${opsDebug(c.agent.ops)}\ntypist ${opsDebug(c.typist.ops)}`,
    );
  }
  const got: [string, ConflictKind][] = r.err.conflicts.map((x) => [x.blockId, x.kind]);
  const gs = sorted(got);
  const ws = sorted(want);
  if (gs.length !== ws.length || gs.some((s, i) => s !== ws[i])) {
    throw new Error(
      `conflicts ${pairsDebug(got)} != ${pairsDebug(want)}\nagent ${opsDebug(c.agent.ops)}\ntypist ${opsDebug(
        c.typist.ops,
      )}`,
    );
  }
  return want;
}

function sorted(v: readonly [string, ConflictKind][]): string[] {
  return v.map(([id, k]) => `${id} ${kindDebug(k)}`).toSorted(cmpStr);
}

function opKind(op: Op): string {
  switch (op.kind) {
    case "Text":
      return "text";
    case "Attr":
      return "attr";
    case "Delete":
      return "delete";
    case "Insert":
      return "insert";
    case "Move":
      return "move";
  }
}

/** The generator reaches every edit kind on both sides and every overlap kind (else the properties prove little). */
export function coverage(seeds: number): void {
  const seen = new Map<string, number>();
  const bump = (k: string): void => {
    seen.set(k, (seen.get(k) ?? 0) + 1);
  };
  for (let seed = 0n; seed < BigInt(seeds); seed++) {
    const c = caseOf(seed, 4);
    for (const [side, ops] of [
      ["agent", c.agent.ops],
      ["typist", c.typist.ops],
    ] as const) {
      for (const op of ops) bump(`${side} ${opKind(op)}`);
    }
    for (const [, k] of overlap(seed)) bump(kindDebug(k));
  }
  const sides = ["agent", "typist"].flatMap((s) =>
    ["text", "attr", "delete", "insert", "move"].map((k) => `${s} ${k}`),
  );
  const kinds = ["BothChanged", "ChangedDeleted", "DeletedChanged"];
  const missing = [...sides, ...kinds].filter((k) => (seen.get(k) ?? 0) < 3);
  const seenDebug = JSON.stringify(Object.fromEntries(seen));
  console.error(`generator coverage over ${seeds} seeds: ${seenDebug}`);
  if (missing.length > 0) {
    throw new Error(`rarely or never generated: ${JSON.stringify(missing)} in ${seenDebug}`);
  }
}

/**
 * Markdown on a typed page merges the agent's changes onto the base and rebases successfully.
 * Typist-changed blocks match current; agent-changed blocks match mine.
 */
export function markdownOntoTyped(seed: bigint): void {
  const c = caseOf(seed, 4);
  const md = toMarkdownWith(edited(c.base, c.agent.ops), { ...MarkdownOpts.default(), blockIds: true });
  const mine = fromMarkdownOnto(c.base, md);
  const current = typeInto(c);
  const r = rebase(c.base, mine, current);
  if ("err" in r) {
    throw new Error(`${conflictDebug(r.err)}\nagent ${opsDebug(c.agent.ops)}\ntypist ${opsDebug(c.typist.ops)}`);
  }
  const got = r.ok;
  const keeps = (id: string, d: Doc): boolean => same(own(got.findBlock(id)), own(d.findBlock(id)));
  const typist = [...c.typist.touch.own].filter((id) => !keeps(id, current));
  const agent = [...c.agent.touch.own].filter((id) => !keeps(id, mine));
  if (typist.length === 0 && agent.length === 0) return;
  throw new Error(
    `lost typist ${JSON.stringify(typist)} / agent ${JSON.stringify(agent)}\nagent ${opsDebug(
      c.agent.ops,
    )}\ntypist ${opsDebug(c.typist.ops)}`,
  );
}

/** What a side's edit of a block decides: kind and attrs of a container, all of anything else. */
function own(n: Node | undefined): Node | undefined {
  if (n === undefined) return undefined;
  const out = n.clone();
  if (isContainer(n)) out.content = [];
  return out;
}
