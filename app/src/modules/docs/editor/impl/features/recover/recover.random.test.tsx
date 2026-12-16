// @vitest-environment jsdom
// Seeded rounds per structural change: B types runs at random offsets (A sees some, or none) while A moves the block
// or its neighbour, or turns it into another type. Typed characters are unique, so "exactly once" is checkable.
import "../../../testing/setup";
import { describe, expect, it } from "vitest";
import { act } from "@testing-library/react";
import type { Editor } from "@tiptap/core";
import { block, caretBlock, caretIn, doubts, flush, group, json, notices, p, pair, rewrite, seeded, send, settle, settleAll, table, textOf, type, type J } from "./testkit";
import { storeOf } from "./store";

const ROUNDS = 50;
const SEED = 0;
/** Most typed characters a kind may leave in doubt notices. With rewrites: seeds 0-11 measured at most 0.37% in one
 * test (3 clients), so 2% still catches a slide toward "everything is doubt" long before 5% would. */
const DOUBT_RATE = 0.05;
const DOUBT_RATE_REWRITE = 0.02;
/** Most of one round's typing that may go to doubt. */
const ROUND_DOUBT = 0.5;
const WORDS = "sand heat block grid site turbine storage relay inverter dispatch".split(" ");
type Kind = "down" | "up" | "heading" | "bulletList" | "panel" | "row" | "delete" | "rewrite" | "solo-offline";

let code = 0x4e00;
const fresh = (n: number) => Array.from({ length: n }, () => String.fromCharCode(code++)).join("");
const id = (r: number, k: string) => `${k}${String(r).padStart(4, "0")}zzzzz`.slice(0, 10);
const words = (rnd: () => number) => Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => WORDS[Math.floor(rnd() * WORDS.length)]).join(" ");

type Env = ReturnType<typeof pair>;
/** What was typed: each character and the block the typist's caret was in. */
type Typed = { ch: string; id: string | null }[];

/** Blocks for one round, appended at the end; returns where A acts and where B types. */
function layout(rnd: () => number, kind: Kind, r: number): { nodes: J[]; mover: string; typist: string; dir: 1 | -1 } {
  const dir = kind === "up" ? -1 : kind === "down" ? 1 : rnd() < 0.5 ? -1 : 1;
  if (kind === "row") {
    const ids = Array.from({ length: 8 }, (_, i) => id(r, `c${i}`));
    const rows = [0, 1, 2, 3].map(() => [words(rnd), words(rnd)]);
    const col = Math.floor(rnd() * 2);
    const typist = rnd() < 0.5 ? ids[4 + col] : ids[(2 + dir) * 2 + col];
    return { nodes: [p(words(rnd), id(r, "x")), table(id(r, "t"), rows, ids), p(words(rnd), id(r, "z"))], mover: ids[4]!, typist: typist!, dir };
  }
  const [x, y, z] = ["x", "y", "z"].map((k) => id(r, k));
  const moves = kind === "up" || kind === "down";
  const typist = moves && rnd() < 0.5 ? (dir < 0 ? x : z) : y;
  return { nodes: [p(words(rnd), x!), p(words(rnd), y!), p(words(rnd), z!)], mover: y!, typist: typist!, dir };
}

function structural(ed: Editor, kind: Kind, mover: string, dir: 1 | -1): void {
  caretIn(ed, mover, 1);
  if (kind === "row") act(() => void ed.commands.osTableMove("row", dir));
  else if (kind === "up" || kind === "down") act(() => void ed.commands.osMoveBlock(dir < 0 ? "up" : "down"));
  else if (kind === "delete") act(() => void ed.commands.osDeleteBlock());
  else if (kind !== "rewrite") act(() => void ed.commands.osTurnInto(kind, kind === "heading" ? { level: 2 } : undefined));
}

/** B types a few short runs (key by key, or at once like a paste), at times at a new offset in `target`, at times
 * letting A see them. */
function typeRuns(env: Env, rnd: () => number, target: string | null, out: Typed, n: number): void {
  for (let i = 0; i < n; i += 1) {
    if (rnd() < 0.3 && target) caretIn(env.eb(), target, Math.floor(rnd() * (block(env.eb(), target)!.node.content.size + 1)));
    const run = fresh(1 + Math.floor(rnd() * 4));
    for (const ch of run) out.push({ ch, id: caretBlock(env.eb()) });
    if (rnd() < 0.5) type(env.eb(), run);
    else act(() => void env.eb().view.dispatch(env.eb().state.tr.insertText(run)));
    if (rnd() < 0.4) send(env.b, env.a);
  }
}

/** A types a little in the same block too, at times sending it to B before the change (not when A deletes it). */
function aTypes(env: Env, rnd: () => number, target: string, out: Typed): void {
  if (rnd() < 0.6) return;
  caretIn(env.ea(), target, Math.floor(rnd() * (block(env.ea(), target)!.node.content.size + 1)));
  const ch = fresh(1);
  out.push({ ch, id: caretBlock(env.ea()) });
  type(env.ea(), ch);
  if (rnd() < 0.5) send(env.a, env.b);
}

/** B alone, offline: types, deletes, moves and turns its own blocks, then comes back online. Nothing is concurrent,
 * so recovery must write nothing and show nothing, and the server ends with exactly B's page. */
async function soloRound(env: Env, rnd: () => number, r: number, typed: Typed): Promise<void> {
  const ids = layout(rnd, "heading", r).nodes;
  const eb = env.eb();
  act(() => void eb.view.dispatch(eb.state.tr.insert(eb.state.doc.content.size, ids.map((n) => eb.schema.nodeFromJSON(n)))));
  await settle(env.a, env.b);
  const blocks = ids.map((n) => (n.attrs as { blockId: string }).blockId);
  for (let i = 0, n = 2 + Math.floor(rnd() * 6); i < n; i += 1) soloEdit(env.eb(), rnd, blocks[Math.floor(rnd() * blocks.length)]!, typed);
  const [mine, shown] = [json(env.eb()), notices(env.eb()).length];
  await settle(env.a, env.b);
  expect([json(env.ea()), json(env.eb()), notices(env.eb()).length], `solo round ${r}`).toEqual([mine, mine, shown]);
}

/** One offline edit of B's: a run of typing (mostly), a delete, a move or a Turn into. */
function soloEdit(ed: Editor, rnd: () => number, target: string, typed: Typed): void {
  const pick = rnd();
  if (pick < 0.55) return typeAt(ed, rnd, target, typed);
  if (pick < 0.7) return deleteIn(ed, rnd, target, typed);
  caretIn(ed, target, 0);
  if (pick < 0.85) act(() => void ed.commands.osMoveBlock(rnd() < 0.5 ? "up" : "down"));
  else act(() => void (rnd() < 0.5 ? ed.commands.osTurnInto("heading", { level: 3 }) : ed.commands.osTurnInto("paragraph")));
}

function typeAt(ed: Editor, rnd: () => number, target: string, typed: Typed): void {
  caretIn(ed, target, Math.floor(rnd() * (block(ed, target)!.node.content.size + 1)));
  const run = fresh(1 + Math.floor(rnd() * 4));
  for (const ch of run) typed.push({ ch, id: target });
  if (rnd() < 0.5) type(ed, run);
  else act(() => void ed.view.dispatch(ed.state.tr.insertText(run)));
}

/** Deletes a short range in the block; what it held of the typing is no longer expected anywhere. */
function deleteIn(ed: Editor, rnd: () => number, target: string, typed: Typed): void {
  const b = block(ed, target)!;
  const from = b.pos + 1 + Math.floor(rnd() * (b.node.content.size + 1));
  const to = Math.min(b.pos + 1 + b.node.content.size, from + 1 + Math.floor(rnd() * 3));
  const gone = new Set(ed.state.doc.textBetween(from, to));
  act(() => void ed.view.dispatch(ed.state.tr.delete(from, to)));
  typed.splice(0, typed.length, ...typed.filter(({ ch }) => !gone.has(ch)));
}

async function round(env: Env, rnd: () => number, kind: Kind, r: number, typed: Typed): Promise<void> {
  if (kind === "solo-offline") return soloRound(env, rnd, r, typed);
  const { nodes, mover, typist, dir } = layout(rnd, kind, r);
  const ea = env.ea();
  act(() => void ea.view.dispatch(ea.state.tr.insert(ea.state.doc.content.size, nodes.map((n) => ea.schema.nodeFromJSON(n)))));
  await settle(env.a, env.b);
  caretIn(env.eb(), typist, Math.floor(rnd() * (block(env.eb(), typist)!.node.content.size + 1)));
  typeRuns(env, rnd, typist, typed, 1 + Math.floor(rnd() * 3));
  if (kind !== "delete") aTypes(env, rnd, typist, typed);
  structural(env.ea(), kind, mover, dir);
  typeRuns(env, rnd, typist, typed, Math.floor(rnd() * 3));
  if (rnd() < 0.5) {
    send(env.a, env.b);
    await flush();
    typeRuns(env, rnd, null, typed, 1);
  }
  await settle(env.a, env.b);
}

/** Every character's blocks in the page (by blockId). */
function pageOf(ed: Editor): Map<string, (string | null)[]> {
  const out = new Map<string, (string | null)[]>();
  ed.state.doc.descendants((node) => {
    if (node.isTextblock) for (const ch of node.textContent) out.set(ch, [...(out.get(ch) ?? []), node.attrs.blockId as string | null]);
    return !node.isTextblock;
  });
  return out;
}

const counts = (s: string) => [...s].reduce((m, ch) => m.set(ch, (m.get(ch) ?? 0) + 1), new Map<string, number>());

/** Per test: rounds, typed characters, the ones in doubt notices (and of those, the ones the page holds too), notices
 * shown, and the largest share of one round's typing that went to doubt. */
type Tally = { rounds: number; typed: number; doubt: number; doubtInPage: number; notices: number; worst: number };
const tally0 = (): Tally => ({ rounds: 0, typed: 0, doubt: 0, doubtInPage: 0, notices: 0, worst: 0 });

/** Each typed character: at most once in the page, in the block it was typed in; never lost; in the page and a
 * notice both only when recovery flagged that notice as doubt. */
function audit(eds: Editor[], typed: Typed, label: string): { doubt: number; both: number } {
  const page = pageOf(eds[0]!);
  const noticed = counts(eds.flatMap((e) => notices(e)).join(""));
  const doubted = new Set(eds.flatMap((e) => doubts(e)).join(""));
  const bad = typed.filter(({ ch, id: blockId }) => {
    const at = page.get(ch) ?? [];
    const n = noticed.get(ch) ?? 0;
    const both = at.length === 1 && n === 1 && !doubted.has(ch);
    return at.length > 1 || n > 1 || at.length + n < 1 || both || (at.length === 1 && at[0] !== blockId);
  });
  expect(bad.map(({ ch, id: blockId }) => `${ch}@${blockId}: ${JSON.stringify(page.get(ch) ?? null)} notice ${noticed.get(ch) ?? 0}`), label).toEqual([]);
  for (const e of eds.slice(1)) expect(json(e), label).toBe(json(eds[0]!));
  return { doubt: typed.filter(({ ch }) => doubted.has(ch)).length, both: typed.filter(({ ch }) => page.has(ch) && noticed.has(ch)).length };
}

/** Runs one round and its audit, counting it in `tally`. */
async function audited(eds: () => Editor[], tally: Tally, typed: Typed, label: string, run: () => Promise<void>): Promise<void> {
  const [typed0, doubt0] = [typed.length, tally.doubt];
  await run();
  const { doubt, both } = audit(eds(), typed, label);
  const shown = eds().reduce((n, e) => n + notices(e).length, 0);
  Object.assign(tally, { rounds: tally.rounds + 1, typed: typed.length, doubt, doubtInPage: both, notices: shown });
  if (typed.length > typed0) tally.worst = Math.max(tally.worst, (doubt - doubt0) / (typed.length - typed0));
}

const pct = (x: number) => `${(100 * x).toFixed(2)}%`;
const summary = (t: Tally) =>
  `rounds ${t.rounds}, typed ${t.typed}, doubt ${t.doubt} (${pct(t.doubt / Math.max(1, t.typed))}), doubt also in page ${t.doubtInPage}, notices ${t.notices}, worst round ${pct(t.worst)}`;

/** The doubt-rate gate: reported on every run, failing past `bound` per character or ROUND_DOUBT in one round. */
async function gate(t: Tally, bound: number, annotate: (message: string) => Promise<unknown>): Promise<void> {
  await annotate(summary(t));
  expect(t.doubt / Math.max(1, t.typed), `doubt rate over ${pct(bound)}: ${summary(t)}`).toBeLessThanOrEqual(bound);
  expect(t.worst, `one round over ${pct(ROUND_DOUBT)} doubt: ${summary(t)}`).toBeLessThanOrEqual(ROUND_DOUBT);
}

/** Every tally by test name, for a seed sweep to read. */
const tallies = new Map<string, Tally>();
const nonDoubt = (eds: Editor[]) => eds.flatMap((e) => (storeOf(e)?.items ?? []).filter((n) => !n.doubt).map((n) => n.text));

describe("seeded rounds: B's typing survives A's structural change exactly once", () => {
  for (const kind of ["down", "up", "heading", "bulletList", "panel", "row", "delete", "solo-offline"] as const) {
    it(`${ROUNDS} rounds: ${kind}`, async ({ annotate }) => {
      const env = pair({ type: "doc", content: [p("start", "start00000")] });
      await flush();
      act(() => env.eb().view.focus());
      expect(env.eb().view.hasFocus()).toBe(true);
      const rnd = seeded(kind.length * 7919 + kind.charCodeAt(0) + SEED * 7);
      const typed: Typed = [];
      const tally = tally0();
      tallies.set(`2 clients ${kind}`, tally);
      const eds = () => [env.ea(), env.eb()];
      for (let r = 0; r < ROUNDS; r += 1) await audited(eds, tally, typed, `${kind} round ${r}`, () => round(env, rnd, kind, r, typed));
      if (kind === "delete") expect(notices(env.eb()).length).toBeGreaterThan(0);
      else expect(nonDoubt(eds())).toEqual([]);
      await gate(tally, kind === "solo-offline" ? 0 : DOUBT_RATE, annotate);
      if (kind === "solo-offline") expect([tally.notices, tally.typed > ROUNDS], summary(tally)).toEqual([0, true]);
      expect(textOf(env.ea(), "start00000")).toBe("start");
      env.unmount();
    }, 60_000);
  }
});

type Group = ReturnType<typeof group>;
const at = (ed: Editor, blockId: string, rnd: () => number) => caretIn(ed, blockId, Math.floor(rnd() * (block(ed, blockId)!.node.content.size + 1)));

/** Client `who` types short runs (at times at a new offset in `target`), at times sending them to one peer. */
function runs(g: Group, who: number, rnd: () => number, target: string | null, out: Typed, n: number): void {
  const ed = g.eds[who];
  for (let i = 0; i < n; i += 1) {
    if (rnd() < 0.3 && target && block(ed!(), target)) at(ed!(), target, rnd);
    const run = fresh(1 + Math.floor(rnd() * 4));
    for (const ch of run) out.push({ ch, id: caretBlock(ed!()) });
    if (rnd() < 0.5) type(ed!(), run);
    else act(() => void ed!().view.dispatch(ed!().state.tr.insertText(run)));
    if (rnd() < 0.4) send(g.ys[who]!, g.ys[Math.floor(rnd() * g.ys.length)]!);
  }
}

/** A round: B (and C) type in a block while A rewrites the whole page before and/or after its structural change;
 * C at times types right after receiving the rewrite, and hands both to B at once (the duplicate's recipe). */
async function rewriteRound(g: Group, rnd: () => number, kind: Kind, r: number, typed: Typed): Promise<void> {
  const { nodes, mover, typist, dir } = layout(rnd, kind, r);
  const A = g.eds[0]!();
  act(() => void A.view.dispatch(A.state.tr.insert(A.state.doc.content.size, nodes.map((n) => A.schema.nodeFromJSON(n)))));
  await settleAll(g.ys);
  for (let who = 1; who < g.ys.length; who += 1) {
    at(g.eds[who]!(), typist, rnd);
    runs(g, who, rnd, typist, typed, 1 + Math.floor(rnd() * 3));
  }
  if (kind !== "delete" && rnd() < 0.4) {
    at(g.eds[0]!(), typist, rnd);
    runs(g, 0, rnd, typist, typed, 1);
  }
  const when = rnd();
  if (when < 0.67 || kind === "rewrite") rewrite(g.ys[0]!);
  structural(g.eds[0]!(), kind, mover, dir);
  if (when >= 0.33) rewrite(g.ys[0]!);
  runs(g, 1, rnd, typist, typed, Math.floor(rnd() * 3));
  if (g.ys.length > 2 && rnd() < 0.7) {
    send(g.ys[0]!, g.ys[2]!);
    await flush();
    runs(g, 2, rnd, typist, typed, 1 + Math.floor(rnd() * 2));
    if (rnd() < 0.6) send(g.ys[2]!, g.ys[1]!);
  }
  if (rnd() < 0.5) {
    send(g.ys[0]!, g.ys[1]!);
    await flush();
    runs(g, 1, rnd, null, typed, 1);
  }
  await settleAll(g.ys);
}

describe("seeded rounds with whole-page rewrites mixed in: no character twice, none lost silently", () => {
  for (const n of [2, 3])
    for (const kind of ["down", "up", "heading", "bulletList", "panel", "row", "delete", "rewrite"] as const)
      it(`${n} clients, ${ROUNDS} rounds: ${kind} and rewrites`, async ({ annotate }) => {
        const g = group({ type: "doc", content: [p("start", "start00000")] }, n);
        await flush();
        act(() => g.eds[1]!().view.focus());
        const rnd = seeded(n * 104729 + kind.length * 7919 + kind.charCodeAt(0) + SEED * 7);
        const typed: Typed = [];
        const tally = tally0();
        tallies.set(`${n} clients ${kind} and rewrites`, tally);
        const eds = () => g.eds.map((e) => e());
        for (let r = 0; r < ROUNDS; r += 1) await audited(eds, tally, typed, `${n} clients ${kind} round ${r}`, () => rewriteRound(g, rnd, kind, r, typed));
        if (kind !== "delete") expect(nonDoubt(eds())).toEqual([]);
        await gate(tally, DOUBT_RATE_REWRITE, annotate);
        expect(textOf(g.eds[0]!(), "start00000")).toBe("start");
        g.unmount();
      }, 180_000);
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
