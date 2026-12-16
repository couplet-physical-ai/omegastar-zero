// @vitest-environment jsdom
// Seeded rounds with two and three clients. After each peer change, my next key (typed the way ProseMirror types DOM
// input) must land at my caret's logical place on every converged client.
import "../testing/setup";
import { describe, expect, it, vi } from "vitest";
import { act, render } from "@testing-library/react";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { prosemirrorJSONToYXmlFragment } from "@tiptap/y-tiptap";
import { TextSelection, type Transaction } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import DocEditorImpl from "./DocEditorImpl";
import { caretKeepKey } from "./caretKeep";
import { pmSchema } from "../../schema/pm";
import { yFragmentToJSON } from "../../schema/yjson";
import type { DocServices } from "../types";

const ROUNDS = 100;
/** Client ids are fixed so Yjs's order for two inserts at one gap (lower id first) is the same on every run. */
const ME = 20;
const user = { id: "u", name: "U", email: "u@example.com", color: "#ff6363" };
const services = { openLink: () => {} } as unknown as DocServices;
const blockId = (i: number) => `b${i}aaaaaaaa`;

const flush = async () => {
  for (let i = 0; i < 3; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

/** Lehmer RNG: the seed and round in every message reproduce a failure. */
function rng(seed: number) {
  let s = seed;
  return (n: number) => ((s = (s * 48271) % 2147483647), s % Math.max(1, n));
}

/** Never-used characters, so one character names one place and neighbours compare by value. */
function charSource() {
  let code = 0x4e00;
  return (n: number) => Array.from({ length: n }, () => String.fromCharCode(code++)).join("");
}

interface Client {
  id: number;
  y: Y.Doc;
  ed: Editor;
}

type Run = { text: string; bold?: boolean };
const para = (i: number, runs: Run[]) => ({
  type: "paragraph",
  attrs: { blockId: blockId(i) },
  content: runs.filter((r) => r.text).map((r) => ({ type: "text", text: r.text, ...(r.bold ? { marks: [{ type: "bold" }] } : {}) })),
});

/** Clients on one doc; the first is me: focused (hasFocus stubbed, the way a typist's editor has it). */
async function room(ids: number[], blocks: Run[][]) {
  const ys = ids.map((id) => Object.assign(new Y.Doc(), { clientID: id }));
  prosemirrorJSONToYXmlFragment(pmSchema(), { type: "doc", content: blocks.map((b, i) => para(i, b)) }, ys[0]!.getXmlFragment("default"));
  for (const y of ys.slice(1)) Y.applyUpdate(y, Y.encodeStateAsUpdate(ys[0]!));
  const rs = ys.map((y) => render(<DocEditorImpl ydoc={y} awareness={new Awareness(y)} pageId="p" readOnly={false} visible synced user={user} width="narrow" services={services} toolbarEl={null} onMounted={() => {}} />));
  await flush();
  const cs: Client[] = rs.map((r, i) => ({ id: ids[i]!, y: ys[i]!, ed: (r.container.querySelector(".ProseMirror") as unknown as { editor: Editor }).editor }));
  const me = cs[0]!;
  act(() => me!.ed.view.focus());
  me!.ed.view.hasFocus = () => true;
  const log = { fixes: 0, marks: 0, wrote: 0 };
  me!.ed.on("transaction", ({ appendedTransactions }: { appendedTransactions: Transaction[] }) => {
    for (const t of appendedTransactions.filter((x) => x.getMeta(caretKeepKey))) {
      log.fixes += 1;
      log.marks += t.storedMarksSet ? 1 : 0;
      log.wrote += t.docChanged ? 1 : 0;
    }
  });
  return { cs, me, peers: cs.slice(1), log, unmount: () => rs.forEach((r) => r.unmount()) };
}

/** Types `text` the way ProseMirror does for DOM input: the handleTextInput props, else the default insert. */
function key(ed: Editor, text: string) {
  const v = ed.view;
  const { from, to } = v.state.selection;
  const deflt = () => v.state.tr.insertText(text, from, to);
  act(() => void (v.someProp("handleTextInput", (f) => f(v, from, to, text, deflt)) || v.dispatch(deflt())));
}

function deliver(from: Client, to: Client) {
  const update = Y.encodeStateAsUpdate(from.y, Y.encodeStateVector(to.y));
  act(() => Y.applyUpdate(to.y, update));
}

/** Every client sends what it has to every other one, pairs in a random order. */
function converge(cs: Client[], rnd: (n: number) => number) {
  const pairs = cs.flatMap((a) => cs.filter((b) => b !== a).map((b) => [a, b] as const));
  while (pairs.length) {
    const [a, b] = pairs.splice(rnd(pairs.length), 1)[0]!;
    deliver(a, b);
  }
}

function block(ed: Editor, id: string): { pos: number; text: string; type: string } {
  let hit = { pos: -1, text: "", type: "" };
  ed.state.doc.descendants((n, p) => {
    if (n.isTextblock && n.attrs.blockId === id) hit = { pos: p, text: n.textContent, type: n.type.name };
    return hit.pos < 0 && !n.isTextblock;
  });
  return hit;
}
const at = (ed: Editor, id: string, offset: number) => block(ed, id).pos + 1 + offset;
const select = (ed: Editor, from: number, to = from) => act(() => void ed.view.dispatch(ed.state.tr.setSelection(TextSelection.create(ed.state.doc, from, to))));
const order = (ed: Editor) => Array.from({ length: ed.state.doc.childCount }, (_, i) => ed.state.doc.child(i).attrs.blockId as string);

/** My selection as [blockId, anchor offset, head offset]. */
function mySel(ed: Editor): [string, number, number] {
  const { $anchor, $head } = ed.state.selection;
  return [$head.parent.attrs.blockId as string, $anchor.parentOffset, $head.parentOffset];
}

function sameDocs(cs: Client[]) {
  const docs = cs.map((c) => JSON.stringify(c.ed.state.doc.toJSON()));
  return docs.every((d) => d === docs[0]);
}

type Ins = { client: number; gap: number; text: string };
type Edit = { ins: Ins[]; dels: [number, number][] };

/** A block's text after concurrent edits made on one base, merged as Yjs does: deleted base characters drop out, an insert
 * sits at its gap (lower clientID first); slots[g] is where a caret keeping to base[g - 1] ends up. */
function layout(base: string, e: Edit): { text: string; slots: number[] } {
  const dead = (i: number) => e.dels.some(([f, t]) => i >= f && i < t);
  let text = "";
  const slots: number[] = [];
  for (let g = 0; g <= base.length; g += 1) {
    slots.push(text.length);
    text += e.ins.filter((x) => x.gap === g).toSorted((x, y) => x.client - y.client).map((x) => x.text).join("");
    if (g < base.length && !dead(g)) text += base[g];
  }
  return { text, slots };
}

type Op = { block: number; ins?: { gap: number; text: string }; del?: [number, number] };
type Rnd = (n: number) => number;
interface Ctx {
  cs: Client[];
  me: Client;
  peers: Client[];
  rnd: Rnd;
  fresh: (n: number) => string;
  label: string;
  log: { fixes: number; marks: number; wrote: number };
}
/** One round's base: block texts, my block `i`, my caret `c` (a range's end) and a range's start `s`. */
type Base = { rnd: Rnd; fresh: (n: number) => string; texts: string[]; i: number; c: number; s: number };

/** A 1-3 character range inside [lo, hi), or null when that is empty. */
function delIn(rnd: Rnd, lo: number, hi: number): [number, number] | null {
  if (hi <= lo) return null;
  const f = lo + rnd(hi - lo);
  return [f, Math.min(hi, f + 1 + rnd(3))];
}
const insAt = (b: Base, blockAt: number, gap: number): Op => ({ block: blockAt, ins: { gap, text: b.fresh(1 + b.rnd(3)) } });
const delOr = (b: Base, blockAt: number, del: [number, number] | null, gap: number): Op => (del ? { block: blockAt, del } : insAt(b, blockAt, gap));

/** A peer's change outside my range: anywhere before or after it, exactly at either edge, or in an earlier block. */
function outside(b: Base): Op {
  const n = b.texts[b.i]!.length;
  const pick = b.rnd(5);
  if (pick === 0 && b.i > 0) return insAt(b, b.rnd(b.i), 0);
  if (pick === 1) return insAt(b, b.i, b.rnd(2) ? b.s : b.c);
  if (pick === 2) return insAt(b, b.i, b.rnd(2) ? b.rnd(b.s + 1) : b.c + b.rnd(n - b.c + 1));
  return delOr(b, b.i, b.rnd(2) ? delIn(b.rnd, 0, b.s) : delIn(b.rnd, b.c, n), b.c);
}

const GEN = {
  "insert before": (b: Base) => insAt(b, b.i, b.rnd(b.c)),
  "delete before": (b: Base) => delOr(b, b.i, delIn(b.rnd, 0, b.c), 0),
  "insert in an earlier block": (b: Base) => {
    const j = b.rnd(b.i);
    return insAt(b, j, b.rnd(b.texts[j]!.length + 1));
  },
  "delete in an earlier block": (b: Base) => {
    const j = b.rnd(b.i);
    return delOr(b, j, delIn(b.rnd, 0, b.texts[j]!.length), 0);
  },
  "insert at my caret, theirs first": (b: Base) => insAt(b, b.i, b.c),
  "insert at my caret, mine first": (b: Base) => insAt(b, b.i, b.c),
  "range: change outside it": outside,
} satisfies Record<string, (b: Base) => Op>;
type Kase = keyof typeof GEN;
const KASES = Object.keys(GEN) as Kase[];

function apply(p: Client, op: Op) {
  const id = blockId(op.block);
  const tr = op.ins ? p.ed.state.tr.insertText(op.ins.text, at(p.ed, id, op.ins.gap)) : p.ed.state.tr.delete(at(p.ed, id, op.del![0]), at(p.ed, id, op.del![1]));
  act(() => void p.ed.view.dispatch(tr));
}

function editOf(ops: Op[], peers: Client[], b: number): Edit {
  const mine = ops.map((op, n) => ({ op, client: peers[n]!.id })).filter((x) => x.op.block === b);
  return {
    ins: mine.flatMap(({ op, client }) => (op.ins ? [{ client, ...op.ins }] : [])),
    dels: mine.flatMap(({ op }) => (op.del ? [op.del] : [])),
  };
}

/** The peers' updates reach me one by one in a random order, or (three clients) merged into one update. */
function toMe(ctx: Ctx): string {
  const [A, C] = ctx.peers;
  const mode = C ? ctx.rnd(3) : 0;
  if (mode === 2) {
    deliver(A!, C!);
    deliver(C!, ctx.me);
    return "merged";
  }
  const seq = mode === 1 ? [C, A] : [A, C];
  for (const p of seq.filter(Boolean)) deliver(p!, ctx.me);
  return seq.filter(Boolean).map((p) => p!.id).join(">");
}

/** Keeps every block between 6 and 60 characters (a synced peer edit before the round starts). */
function tidy(ctx: Ctx, count: number) {
  const A = ctx.peers[0];
  for (let b = 0; b < count; b += 1) {
    const t = block(A!.ed, blockId(b)).text;
    if (t.length < 6) apply(A!, { block: b, ins: { gap: t.length, text: ctx.fresh(8) } });
    if (t.length > 60) apply(A!, { block: b, del: [30, t.length] });
  }
  converge(ctx.cs, ctx.rnd);
}

function pickBase(ctx: Ctx, kase: Kase, texts: string[]): Base {
  const { rnd } = ctx;
  const i = kase.includes("earlier") ? 1 + rnd(texts.length - 1) : rnd(texts.length);
  const n = texts[i]!.length;
  const c = kase.endsWith("before") ? 1 + rnd(n) : rnd(n + 1);
  const s = kase.startsWith("range") ? rnd(n) : c;
  return { rnd, fresh: ctx.fresh, texts, i, c: kase.startsWith("range") ? s + 1 + rnd(n - s) : c, s };
}

/** What my block must read after my key `k2` (and `k1`, typed before the peers' updates reached me). */
function wantMine(b: Base, e: Edit, k: { first: boolean; k1: string; k2: string }): string {
  if (k.first) return layout(b.texts[b.i]!, { ...e, ins: [...e.ins, { client: ME, gap: b.c, text: k.k1 + k.k2 }] }).text;
  const now = layout(b.texts[b.i]!, e);
  if (b.s !== b.c) return now.text.replace(b.texts[b.i]!.slice(b.s, b.c), k.k2);
  return now.text.slice(0, now.slots[b.c]) + k.k2 + now.text.slice(now.slots[b.c]);
}

/** Where my selection must be once the peers' updates are in, before my next key. */
function wantSel(b: Base, e: Edit, k: { first: boolean; k1: string }): [string, number, number] | string {
  if (b.s !== b.c) return b.texts[b.i]!.slice(b.s, b.c);
  const ins = k.first ? [...e.ins, { client: ME, gap: b.c, text: k.k1 }] : e.ins;
  const now = layout(b.texts[b.i]!, { ...e, ins });
  const o = k.first ? now.text.indexOf(k.k1) + 1 : now.slots[b.c];
  return [blockId(b.i), o!, o!];
}

async function textRound(ctx: Ctx, kase: Kase, count: number, r: number) {
  const { me, peers, rnd } = ctx;
  tidy(ctx, count);
  const texts = Array.from({ length: count }, (_, b) => block(me.ed, blockId(b)).text);
  const b = pickBase(ctx, kase, texts);
  const id = blockId(b.i);
  const back = b.s !== b.c && rnd(2) === 1;
  select(me.ed, at(me.ed, id, back ? b.c : b.s), at(me.ed, id, back ? b.s : b.c));
  const first = kase.endsWith("mine first") || (/before|earlier/.test(kase) && rnd(2) === 1);
  const k = { first, k1: ctx.fresh(1), k2: ctx.fresh(1) };
  if (first) key(me.ed, k.k1);
  const ops = peers.map(() => GEN[kase](b));
  peers.forEach((p, n) => apply(p, ops[n]!));
  const route = toMe(ctx);
  const edits = texts.map((_, n) => editOf(ops, peers, n));
  const sel = mySel(me.ed);
  const got = b.s !== b.c ? me.ed.state.doc.textBetween(me.ed.state.selection.from, me.ed.state.selection.to) : sel;
  key(me.ed, k.k2);
  converge(ctx.cs, rnd);
  const want = texts.map((t, n) => (n === b.i ? wantMine(b, edits[n]!, k) : layout(t, edits[n]!).text));
  const all = ctx.cs.map((c) => texts.map((_, n) => block(c.ed, blockId(n)).text));
  const where = `${ctx.label} ${kase} round ${r}: base ${JSON.stringify(texts[b.i])} sel ${b.s}-${b.c} first ${first} ops ${JSON.stringify(ops)} route ${route}`;
  expect({ sel: got, same: sameDocs(ctx.cs), all }, where).toEqual({ sel: wantSel(b, edits[b.i]!, k), same: true, all: ctx.cs.map(() => want) });
}

/** A server-side write of the whole page: same blockIds and text, every Y item new. */
function rewrite(y: Y.Doc) {
  const frag = y.getXmlFragment("default");
  const json = yFragmentToJSON(frag);
  y.transact(() => {
    frag.delete(0, frag.length);
    prosemirrorJSONToYXmlFragment(pmSchema(), json, frag);
  });
}

type Struct = "down" | "up" | "turn" | "rewrite";
const STRUCT: Record<Struct, (A: Client, heading: boolean) => void> = {
  down: (A) => void A.ed.commands.osMoveBlock("down"),
  up: (A) => void A.ed.commands.osMoveBlock("up"),
  turn: (A, heading) => void (heading ? A.ed.commands.osTurnInto("heading", { level: 2 }) : A.ed.commands.osTurnInto("paragraph")),
  rewrite: (A) => rewrite(A.y),
};
/** The blocks a structural change re-creates or rewrites; the other peer types elsewhere (README, Known limitations). */
const touched = (op: Struct, i: number): number[] => ({ down: [i, i + 1], up: [i - 1, i], turn: [i], rewrite: [] })[op];
const swap = (ids: string[], a: number) => ids.map((x, k) => (k === a ? ids[a + 1] : k === a + 1 ? ids[a] : x));

/** The other peer types into a block the structural change leaves alone (after a rewrite: once it has it). */
function otherPeer(ctx: Ctx, op: Struct, ids: string[], i: number): { id: string; want: string } | null {
  const C = ctx.peers[1];
  if (!C) return null;
  if (op === "rewrite") deliver(ctx.peers[0]!, C);
  const free = ids.filter((_x, k) => k !== i && !touched(op, i).includes(k));
  const id = free[ctx.rnd(free.length)];
  const t = block(C.ed, id!).text;
  const gap = ctx.rnd(t.length + 1);
  const text = ctx.fresh(2);
  act(() => void C.ed.view.dispatch(C.ed.state.tr.insertText(text, at(C.ed, id!, gap))));
  return { id: id!, want: t.slice(0, gap) + text + t.slice(gap) };
}

async function structuralRound(ctx: Ctx, r: number) {
  const { me, rnd } = ctx;
  const A = ctx.peers[0];
  const ids = order(me.ed);
  const i = rnd(ids.length);
  const id = ids[i];
  const was = block(me.ed, id!);
  const c = rnd(was.text.length + 1);
  select(me.ed, at(me.ed, id!, c));
  const ops = (["down", "up", "turn", "rewrite"] as const).filter((o) => (o !== "down" || i < ids.length - 1) && (o !== "up" || i > 0));
  const op = ops[rnd(ops.length)];
  const type = op === "turn" ? (was.type === "heading" ? "paragraph" : "heading") : was.type;
  select(A!.ed, at(A!.ed, id!, rnd(was.text.length + 1)));
  act(() => STRUCT[op!](A!, type === "heading"));
  const other = otherPeer(ctx, op!, ids, i);
  const route = toMe(ctx);
  await flush();
  const sel = [...mySel(me.ed), block(me.ed, id!).type];
  const k = ctx.fresh(1);
  key(me.ed, k);
  converge(ctx.cs, rnd);
  await flush();
  // Turn into heading on the last block makes the editor add an empty paragraph after it: not ours to check.
  const wantOrder = op === "down" ? swap(ids, i) : op === "up" ? swap(ids, i - 1) : ids;
  const where = `${ctx.label} structural round ${r}: ${op} block ${i} caret ${c} route ${route}`;
  const got = { sel, same: sameDocs(ctx.cs), order: order(me.ed).filter((x) => ids.includes(x)), mine: block(me.ed, id!).text, other: other && block(me.ed, other.id).text };
  expect(got, where).toEqual({ sel: [id, c, c, type], same: true, order: wantOrder, mine: was.text.slice(0, c) + k + was.text.slice(c), other: other?.want ?? null });
}

const SEEDS: Record<string, number> = { 2: 7, 3: 11 };

for (const n of [2, 3]) {
  describe(`caretKeep matrix, ${n} clients (${ROUNDS} seeded rounds per case; peers ${n === 2 ? "10" : "10 and 30"}, me ${ME})`, () => {
    // oxlint-disable-next-line unicorn/consistent-function-scoping -- false positive: it reads n from this scope
    const setup = async (seed: number, count: number) => {
      const fresh = charSource();
      const r = await room([ME, 10, 30].slice(0, n), Array.from({ length: count }, () => [{ text: fresh(10) }]));
      return { r, ctx: { cs: r.cs, me: r.me, peers: r.peers, rnd: rng(seed), fresh, label: `${n} clients seed ${seed}`, log: r.log } };
    };
    KASES.forEach((kase, kn) =>
      it(kase, async () => {
        const seed = SEEDS[n]! * 1000 + kn;
        const { r, ctx } = await setup(seed, 4);
        for (let round = 0; round < ROUNDS; round += 1) await textRound(ctx!, kase, 4, round);
        expect(r.log.wrote).toBe(0);
        r.unmount();
      }, 120_000),
    );

    it("a peer's Move down / up, Turn into and whole-page rewrite (same blockIds): typing lands at the same offset", async () => {
      const seed = SEEDS[n]! * 1000 + 99;
      const { r, ctx } = await setup(seed, 4);
      for (let round = 0; round < ROUNDS; round += 1) await structuralRound(ctx!, round);
      expect(r.log.wrote).toBe(0);
      r.unmount();
    }, 180_000);
  });
}

/** Block 1 as [plain][bold][rest]: the lengths of the first plain run, of the first bold run and of the block. */
function runsOf(ed: Editor): { p1: number; pb: number; n: number } {
  const node = ed.state.doc.child(1);
  let [p1, pb, phase] = [0, 0, 0];
  node.forEach((child) => {
    const bold = child.marks.some((m) => m.type.name === "bold");
    phase = phase === 0 && bold ? 1 : phase === 1 && !bold ? 2 : phase;
    if (phase === 0) p1 += child.nodeSize;
    if (phase === 1) pb += child.nodeSize;
  });
  return { p1, pb, n: node.content.size };
}

/** Keeps block 1 as [4-30 plain][3+ bold][4-30 more] (synced peer edits at the start of a round). */
function tidyRuns(ctx: Ctx) {
  const A = ctx.peers[0];
  const put = (gap: number, len: number, bold: boolean) => {
    const sc = A!.ed.schema;
    const tr = A!.ed.state.tr.insert(at(A!.ed, blockId(1), gap), sc.text(ctx.fresh(len), bold ? [sc.marks.bold!.create()] : []));
    act(() => void A!.ed.view.dispatch(tr));
  };
  if (runsOf(A!.ed).pb < 3) put(runsOf(A!.ed).p1, 4, true);
  if (runsOf(A!.ed).p1 < 4) put(runsOf(A!.ed).p1, 6, false);
  if (runsOf(A!.ed).n - runsOf(A!.ed).p1 - runsOf(A!.ed).pb < 4) put(runsOf(A!.ed).n, 6, false);
  if (runsOf(A!.ed).p1 > 30) apply(A!, { block: 1, del: [0, runsOf(A!.ed).p1 - 10] });
  const r = runsOf(A!.ed);
  if (r.n - r.p1 - r.pb > 30) apply(A!, { block: 1, del: [r.n - 10, r.n] });
  converge(ctx.cs, ctx.rnd);
}

const runsBlocks = (fresh: (n: number) => string): Run[][] => [[{ text: fresh(10) }], [{ text: fresh(6) }, { text: fresh(4), bold: true }, { text: fresh(8) }], [{ text: fresh(10) }]];

/** A peer's change around a caret at `c` in block 1, in the plain run before the bold one or anywhere else. */
function aroundCaret(b: Base, r: { p1: number; pb: number; n: number }): { op: Op; kind: string } {
  const lo = r.p1 + r.pb + 1;
  const kinds: [string, () => Op | null][] = [
    ["first run insert", () => insAt(b, 1, b.rnd(r.p1 + 1))],
    ["first run delete", () => ({ block: 1, del: delIn(b.rnd, 0, r.p1)! })],
    ["earlier block", () => insAt(b, 0, b.rnd(b.texts[0]!.length + 1))],
    ["insert before, same run", () => (b.c > lo ? insAt(b, 1, lo + b.rnd(b.c - lo)) : null)],
    ["delete before, same run", () => ({ block: 1, del: delIn(b.rnd, lo - 1, b.c)! })],
    ["at caret", () => insAt(b, 1, b.c)],
    ["after caret", () => (b.c < r.n ? insAt(b, 1, b.c + 1 + b.rnd(r.n - b.c)) : null)],
  ];
  const [kind, make] = kinds[b.rnd(kinds.length)]!;
  const op = make();
  return op ? { op, kind } : { op: insAt(b, 1, 0), kind: "first run insert" };
}

const sel = () => document.getSelection()!;
/** The IME writes `text` at the DOM caret over the `replace` characters before it, as a composition update does. */
function imeWrite(text: string, replace: number) {
  const s = sel();
  const node = s.focusNode;
  const off = s.focusOffset;
  if (node instanceof Text) {
    node.replaceData(off - replace, replace, text);
    s.collapse(node, off - replace + text.length);
    return;
  }
  const t = document.createTextNode(text);
  node!.insertBefore(t, node!.childNodes[off] ?? null);
  s.collapse(t, text.length);
}
const microtasks = () => act(async () => void (await Promise.resolve(), await Promise.resolve()));
const compose = (ed: Editor, type: "compositionstart" | "compositionend", data: string) => ed.view.dom.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));

/** DOM selection writes ProseMirror makes (collapse, extend, ranges), the way a moved DOM caret disturbs an IME. */
function domWrites() {
  const names = ["collapse", "extend", "addRange", "removeAllRanges", "setBaseAndExtent"] as const;
  const spies = names.map((m) => vi.spyOn(Selection.prototype, m));
  return { count: () => spies.reduce((n, s) => n + s.mock.calls.length, 0), restore: () => spies.forEach((s) => s.mockRestore()) };
}

async function imeRound(ctx: Ctx, r: number, stats: { survived: number }) {
  const { me, rnd } = ctx;
  const A = ctx.peers[0];
  tidyRuns(ctx);
  const runs = runsOf(me.ed);
  const texts = [0, 1, 2].map((b) => block(me.ed, blockId(b)).text);
  const b: Base = { rnd, fresh: ctx.fresh, texts, i: 1, c: runs.p1 + runs.pb + 1 + rnd(runs.n - runs.p1 - runs.pb), s: 0 };
  b.s = b.c;
  select(me.ed, at(me.ed, blockId(1), b.c));
  const midWord = rnd(2) === 1;
  const x = midWord ? ctx.fresh(1) : "";
  act(() => compose(me.ed, "compositionstart", ""));
  if (midWord) await act(async () => void (imeWrite(x, 0), await Promise.resolve()));
  const node = sel().focusNode;
  const value = node?.nodeValue;
  const { op, kind } = aroundCaret(b, runs);
  apply(A!, op);
  const writes = domWrites();
  const marks = ctx.log.marks;
  toMe(ctx);
  writes.restore();
  const survived = !!node?.isConnected && node.nodeValue === value;
  stats.survived += survived ? 1 : 0;
  const e = editOf([op], [A!], 1);
  const mid = layout(texts[1]!, { ...e, ins: [...e.ins, ...(midWord ? [{ client: ME, gap: b.c, text: x }] : [])] });
  const wantCaret = midWord ? mid.text.indexOf(x) + 1 : mid.slots[b.c];
  const during = { composing: me.ed.view.composing, caret: mySel(me.ed)[2], dom: me.ed.view.posAtDOM(sel().focusNode!, sel().focusOffset) - at(me.ed, blockId(1), 0), writes: survived ? writes.count() : 0, marks: ctx.log.marks - marks };
  const f = ctx.fresh(2);
  imeWrite(f, x.length);
  act(() => compose(me.ed, "compositionend", f));
  await microtasks();
  const k = ctx.fresh(1);
  key(me.ed, k);
  converge(ctx.cs, rnd);
  const now = layout(texts[1]!, e);
  const want = midWord ? layout(texts[1]!, { ...e, ins: [...e.ins, { client: ME, gap: b.c, text: f + k }] }).text : now.text.slice(0, now.slots[b.c]) + f + k + now.text.slice(now.slots[b.c]);
  const where = `${ctx.label} IME round ${r}: base ${JSON.stringify(texts[1])} caret ${b.c} composing text ${midWord} peer ${kind} ${JSON.stringify(op)}`;
  const got = { during, after: me.ed.view.composing, mine: block(me.ed, blockId(1)).text, same: sameDocs(ctx.cs), others: [0, 2].map((n) => block(me.ed, blockId(n)).text) };
  expect(got, where).toEqual({ during: { composing: true, caret: wantCaret, dom: wantCaret, writes: 0, marks: 0 }, after: false, mine: want, same: true, others: [0, 2].map((n) => layout(texts[n]!, editOf([op], [A!], n)).text) });
}

const names = (marks: readonly { type: { name: string } }[] | null) => (marks ? marks.map((m) => m.type.name).toSorted() : null);
function marksOf(ed: Editor, ch: string): string[] | null {
  let hit: string[] | null = null;
  ed.state.doc.descendants((n) => {
    if (n.isText && n.text!.includes(ch)) hit = names(n.marks);
    return !hit;
  });
  return hit;
}

/** A peer's change before, at or after a caret at `c` in block 1, or in block 0. */
function anyAround(b: Base, n: number): Op {
  const pick = b.rnd(5);
  if (pick === 0) return insAt(b, 1, b.rnd(b.c));
  if (pick === 1) return { block: 1, del: delIn(b.rnd, 0, b.c)! };
  if (pick === 2) return insAt(b, 0, b.rnd(b.texts[0]!.length + 1));
  return insAt(b, 1, pick === 3 || b.c === n ? b.c : b.c + 1 + b.rnd(n - b.c));
}

/** A caret before, after or inside the bold run, or in the plain text after it; bold toggled there (stored marks). */
async function marksRound(ctx: Ctx, r: number, stats: { kept: number; lost: number }) {
  const { me, rnd } = ctx;
  tidyRuns(ctx);
  const { p1, pb, n } = runsOf(me.ed);
  const texts = [0, 1, 2].map((x) => block(me.ed, blockId(x)).text);
  const c = [p1, p1 + pb, p1 + 1 + rnd(pb - 1), p1 + pb + 1 + rnd(n - p1 - pb)][rnd(4)];
  select(me.ed, at(me.ed, blockId(1), c!));
  act(() => void me.ed.commands.toggleBold());
  const want = names(me.ed.state.storedMarks);
  const op = anyAround({ rnd, fresh: ctx.fresh, texts, i: 1, c: c!, s: c! }, n);
  apply(ctx.peers[0]!, op);
  toMe(ctx);
  const kept = !op.del || c === 0 || c! - 1 < op.del[0] || c! - 1 >= op.del[1];
  stats[kept ? "kept" : "lost"] += 1;
  const stored = names(me.ed.state.storedMarks);
  const derived = names(me.ed.state.selection.$from.marks());
  const k = ctx.fresh(1);
  key(me.ed, k);
  converge(ctx.cs, rnd);
  const where = `${ctx.label} marks round ${r}: caret ${c} (bold ${p1}-${p1 + pb}) ${JSON.stringify(texts[1])} stored ${JSON.stringify(want)} peer ${JSON.stringify(op)}`;
  const got = { stored, mine: marksOf(me.ed, k), peer: marksOf(ctx.peers[0]!.ed, k), same: sameDocs(ctx.cs) };
  expect(got, where).toEqual({ stored: kept ? want : null, mine: kept ? want : derived, peer: kept ? want : derived, same: true });
}

const runsSetup = async (seed: number) => {
  const fresh = charSource();
  const r = await room([ME, 10], runsBlocks(fresh));
  return { r, ctx: { cs: r.cs, me: r.me, peers: r.peers, rnd: rng(seed), fresh, label: `IME/marks seed ${seed}`, log: r.log } };
};

describe("caretKeep, 2 clients: IME composition and stored marks", () => {

  // jsdom runs ProseMirror's own composition code (compositionstart/end handlers, the protected composition text node,
  // the DOM observer reading what the IME wrote) on its Safari paths; no real IME, so the IME is modelled as writing at the DOM caret.
  it(`${ROUNDS} rounds: a peer's change mid-composition; the composed text lands where the composition started`, async () => {
    const { r, ctx } = await runsSetup(5003);
    const stats = { survived: 0 };
    for (let round = 0; round < ROUNDS; round += 1) await imeRound(ctx!, round, stats);
    expect([stats.survived > ROUNDS / 5, r.log.wrote]).toEqual([true, 0]);
    r.unmount();
  }, 120_000);

  it(`${ROUNDS} rounds: stored marks set at the caret survive a peer's change while the caret keeps its character`, async () => {
    const { r, ctx } = await runsSetup(6007);
    const stats = { kept: 0, lost: 0 };
    for (let round = 0; round < ROUNDS; round += 1) await marksRound(ctx!, round, stats);
    expect([stats.kept > ROUNDS / 2, stats.lost > 0, r.log.wrote]).toEqual([true, true, 0]);
    r.unmount();
  }, 120_000);

  // Stored marks wait while composing: setting them makes ProseMirror end the composition. Text composed before a peer's
  // change keeps them, as the IME's first character took them (browsers send compositionstart and that write in one task).
  for (const typed of [false, true])
    it(`stored marks: never brought back after my own selection change; while composing (${typed ? "text composed" : "nothing composed yet"}) not set`, async () => {
      const { r, ctx } = await runsSetup(7001);
      const { me } = ctx;
      const { p1, pb } = runsOf(me!.ed);
      select(me!.ed, at(me!.ed, blockId(1), p1 + pb));
      act(() => void me!.ed.commands.toggleBold());
      select(me!.ed, at(me!.ed, blockId(1), p1 + pb));
      expect(me!.ed.state.storedMarks).toBeNull();
      act(() => void me!.ed.commands.toggleBold());
      act(() => compose(me!.ed, "compositionstart", ""));
      const x = typed ? ctx.fresh(1) : "";
      if (typed) await act(async () => void (imeWrite(x, 0), await Promise.resolve()));
      const marks = r.log.marks;
      apply(ctx.peers[0]!, { block: 1, ins: { gap: 1, text: ctx.fresh(2) } });
      toMe(ctx!);
      expect([me!.ed.view.composing, r.log.marks - marks, mySel(me!.ed)[2]]).toEqual([true, 0, p1 + pb + 2 + x.length]);
      const f = ctx.fresh(2);
      imeWrite(f, x.length);
      act(() => compose(me!.ed, "compositionend", f));
      await microtasks();
      key(me!.ed, "k");
      converge(ctx.cs, ctx.rnd);
      // Nothing composed yet: the composed text takes the marks at the caret (bold here), the stored ones are gone.
      const want = typed ? [] : ["bold"];
      expect([block(me!.ed, blockId(1)).text.indexOf(f + "k"), marksOf(me!.ed, f), marksOf(ctx.peers[0]!.ed, f), sameDocs(ctx.cs)]).toEqual([p1 + pb + 2, want, want, true]);
      r.unmount();
    });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
