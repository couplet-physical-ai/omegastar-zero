// Hand cases: one rule each, on small pages.
import { expect, test } from "bun:test";
import {
  type ConflictKind,
  type Doc,
  MarkdownOpts,
  Node,
  RebaseConflict,
  fromMarkdownOnto,
  rebaseOnto,
  toMarkdownWith,
  validate,
} from "../../index.ts";
import type { Json } from "../../index.ts";
import * as json from "../../json.ts";
import { type Op, edited, newChild, para } from "./edits.ts";
import { Page } from "./ydoc.ts";

/** Rust `replacen(from, to, 1)` (no `$` patterns). */
export function replacen(s: string, from: string, to: string): string {
  const i = s.indexOf(from);
  return i < 0 ? s : s.slice(0, i) + to + s.slice(i + from.length);
}

/** Rust `replace(from, to)`: every occurrence (no `$` patterns). */
export function replaceAll(s: string, from: string, to: string): string {
  return s.split(from).join(to);
}

/** `rebase_onto` as a Rust `Result`: only a `RebaseConflict` is an `Err`; anything else propagates. */
export function rebase(base: Doc, mine: Doc, current: Doc): { ok: Doc } | { err: RebaseConflict } {
  try {
    return { ok: rebaseOnto(base, mine, current) };
  } catch (e) {
    if (e instanceof RebaseConflict) return { err: e };
    throw e;
  }
}

/** `format!("{e:?}")` of a `RebaseConflict`. */
export function conflictDebug(e: RebaseConflict): string {
  return `RebaseConflict ${JSON.stringify(e.toJSON())}`;
}

/**
 * Serialize a node like serde_json, with sorted keys and `50` distinct from `50.0`.
 * Equal strings mean Rust's `Node == Node` holds. Failures include both documents.
 */
export function j(d: Doc | Node | undefined): string | undefined {
  if (d === undefined) return undefined;
  return json.stringify(d instanceof Node ? d.toJSON() : d.toJson());
}

export function doc(blocks: Json): Doc {
  return validate({ type: "doc", content: blocks });
}

export function p(id: string, t: string): Json {
  return { type: "paragraph", attrs: { blockId: id }, content: [{ type: "text", text: t }] };
}

export function li(id: string, t: string): Json {
  return { type: "listItem", attrs: { blockId: id }, content: [p(`${id}p`, t)] };
}

export function ul(id: string, items: Json[]): Json {
  return { type: "bulletList", attrs: { blockId: id }, content: items };
}

export function ed(d: Doc, ops: readonly Op[]): Doc {
  return edited(d, ops);
}

export function text(id: string, t: string): Op {
  return { kind: "Text", id, text: t };
}

export function del(id: string): Op {
  return { kind: "Delete", id };
}

export function ins(parent: string | undefined, after: string | undefined, id: string): Op {
  return { kind: "Insert", parent, after, node: para(id, "new") };
}

export function mv(id: string, parent: string | undefined, after: string | undefined): Op {
  return { kind: "Move", id, parent, after };
}

/** The conflicts of a rebase that must fail, as (id, kind). */
export function conflicts(base: Doc, mine: Doc, current: Doc): [string, ConflictKind][] {
  const r = rebase(base, mine, current);
  if ("ok" in r) throw new Error(`expected a conflict, got ${JSON.stringify(r.ok.toJson())}`);
  return r.err.conflicts.map((c) => [c.blockId, c.kind]);
}

export function ok(base: Doc, mine: Doc, current: Doc): Doc {
  const r = rebase(base, mine, current);
  if ("err" in r) throw new Error(`${r.err.toString()}: ${conflictDebug(r.err)}`);
  return r.ok;
}

function three(): Doc {
  return doc([p("aaaaaa01", "one"), p("aaaaaa02", "two"), p("aaaaaa03", "three")]);
}

export function tests(): void {
  test("typist_edit_elsewhere_is_kept_with_the_agents_change", () => {
    const base = three();
    const page = Page.load(ed(base, [text("aaaaaa03", "three, typed")]));
    const current = page.read();
    const before = page.items();
    const got = ok(base, ed(base, [text("aaaaaa01", "one, by the agent")]), current);
    expect(j(got)).toEqual(j(ed(current, [text("aaaaaa01", "one, by the agent")])));
    page.write(got);
    const after = page.items();
    expect(after.get("aaaaaa03"), "the typist's paragraph keeps its Yjs items").toEqual(before.get("aaaaaa03"));
    expect(after.get("aaaaaa02")).toEqual(before.get("aaaaaa02"));
  });

  test("same_block_changed_by_both_is_both_changed", () => {
    const base = three();
    const mine = ed(base, [text("aaaaaa02", "agent")]);
    const current = ed(base, [text("aaaaaa02", "typist")]);
    expect(conflicts(base, mine, current)).toEqual([["aaaaaa02", "both_changed"]]);
    const same = ed(base, [text("aaaaaa02", "agent")]);
    expect(j(ok(base, mine, same)), "the same change on both sides is no conflict").toEqual(j(same));
  });

  test("insert_next_to_blocks_the_typist_deleted", () => {
    const base = three();
    const mine = ed(base, [ins(undefined, "aaaaaa01", "agentnew1")]);
    const oneGone = ed(base, [del("aaaaaa01")]);
    const got = ok(base, mine, oneGone);
    const ids = got.blocks().flatMap((b) => b.blockId() ?? []);
    expect(ids, "left anchor gone: before the right one").toEqual(["agentnew1", "aaaaaa02", "aaaaaa03"]);
    const bothGone = ed(base, [del("aaaaaa01"), del("aaaaaa02")]);
    expect(conflicts(base, mine, bothGone)).toEqual([["agentnew1", "anchor_gone"]]);
    const list = doc([ul("listaaa1", [li("itemaaa1", "a"), li("itemaaa2", "b")]), p("aaaaaa09", "x")]);
    const intoItem = ed(list, [ins("itemaaa1", "itemaaa1p", "agentnew2")]);
    const itemGone = ed(list, [del("itemaaa1")]);
    expect(conflicts(list, intoItem, itemGone)).toEqual([["agentnew2", "anchor_gone"]]);
  });

  test("nested_list_item_edits_on_both_sides_merge", () => {
    const base = doc([ul("listaaa1", [li("itemaaa1", "a"), li("itemaaa2", "b")])]);
    const mine = ed(base, [text("itemaaa1p", "a by agent")]);
    const add: Op = {
      kind: "Insert",
      parent: "listaaa1",
      after: "itemaaa2",
      node: newChild("bulletList", "itemaaa3", "c"),
    };
    const current = ed(base, [text("itemaaa2p", "b by typist"), add]);
    const got = ok(base, mine, current);
    expect(j(got)).toEqual(j(ed(current, [text("itemaaa1p", "a by agent")])));
  });

  test("pipe_table_cells_are_one_block", () => {
    const cell = (kind: string, id: string, t: string): Json => ({ type: kind, content: [p(id, t)] });
    const head = {
      type: "tableRow",
      content: [cell("tableHeader", "headaaa1", "H1"), cell("tableHeader", "headaaa2", "H2")],
    };
    const row = { type: "tableRow", content: [cell("tableCell", "cellaaa1", "A"), cell("tableCell", "cellaaa2", "B")] };
    const base = doc([{ type: "table", attrs: { blockId: "tableaa1" }, content: [head, row] }, p("aaaaaa01", "x")]);
    const md = toMarkdownWith(base, { ...MarkdownOpts.default(), blockIds: true });
    expect(md.includes("| A |"), `a pipe table: ${md}`).toBe(true);
    const mine = fromMarkdownOnto(base, replacen(md, "| A |", "| A by agent |"));
    expect(mine.findBlock("cellaaa1")?.plainText(), "cell ids kept by position").toBe("A by agent");
    const current = ed(base, [text("cellaaa2", "B by typist")]);
    expect(conflicts(base, mine, current)).toEqual([["tableaa1", "both_changed"]]);
  });
}
