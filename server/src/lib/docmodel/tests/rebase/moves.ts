// Moves, ids and structure: agent moves anchor like inserts and carry the typist's text; new ids never clash.
import { expect, test } from "bun:test";
import { repair } from "../../index.ts";
import type { Json } from "../../index.ts";
import { conflicts, doc, ed, ins, j, li, mv, ok, p, text, ul } from "./hand.ts";

function quote(id: string, kids: Json[]): Json {
  return { type: "blockquote", attrs: { blockId: id }, content: kids };
}

export function tests(): void {
  /** A swap of two neighbours is ambiguous (either moved); moving to the end is not. */
  test("agent_moves_anchor_like_inserts_and_keep_typed_text", () => {
    const base = doc([
      p("aaaaaa01", "1"),
      p("aaaaaa02", "2"),
      p("aaaaaa03", "3"),
      quote("quoteaa1", [p("aaaaaa04", "4")]),
    ]);
    const moves = [mv("aaaaaa01", undefined, "quoteaa1"), mv("aaaaaa02", "quoteaa1", "aaaaaa04")];
    const mine = ed(base, moves);
    const typed = [text("aaaaaa01", "1 typed"), text("aaaaaa02", "2 typed"), ins(undefined, "quoteaa1", "typistnew")];
    const current = ed(base, typed);
    const got = ok(base, mine, current);
    const want = ed(current, moves);
    expect(j(got), "moved where the agent put them, with the typist's text").toEqual(j(want));
    const gone = ed(base, [{ kind: "Delete", id: "aaaaaa01" }]);
    expect(conflicts(base, mine, gone)).toEqual([["aaaaaa01", "changed_deleted"]]);
  });

  test("moves_by_both_and_move_cycles_conflict", () => {
    const base = doc([
      p("aaaaaa01", "1"),
      quote("quoteaa1", [p("aaaaaa04", "4")]),
      quote("quoteaa2", [p("aaaaaa05", "5")]),
    ]);
    const mine = ed(base, [mv("aaaaaa01", "quoteaa1", undefined)]);
    const current = ed(base, [mv("aaaaaa01", "quoteaa2", undefined)]);
    expect(conflicts(base, mine, current)).toEqual([["aaaaaa01", "both_changed"]]);
    const same = ed(base, [mv("aaaaaa01", "quoteaa1", undefined)]);
    expect(j(ok(base, mine, same))).toEqual(j(same));
    const aIntoB = ed(base, [mv("quoteaa1", "quoteaa2", "aaaaaa05")]);
    const bIntoA = ed(base, [mv("quoteaa2", "quoteaa1", "aaaaaa04")]);
    expect(conflicts(base, aIntoB, bIntoA)).toEqual([["quoteaa1", "both_changed"]]);
  });

  test("a_new_block_never_takes_an_id_current_holds", () => {
    const base = doc([p("aaaaaa01", "1"), p("aaaaaa02", "2")]);
    const mine = ed(base, [ins(undefined, "aaaaaa01", "samenewid")]);
    const current = ed(base, [ins(undefined, "aaaaaa02", "samenewid")]);
    const got = ok(base, mine, current);
    const ids = got.blocks().flatMap((b) => b.blockId() ?? []);
    expect(ids.length).toBe(4);
    expect(ids[3], "current's block keeps the id").toBe("samenewid");
    expect(
      ids[1] !== undefined && ids[1] !== "samenewid",
      `the agent's block got a fresh id: ${JSON.stringify(ids)}`,
    ).toBe(true);
  });

  test("retyped_container_conflicts_only_when_the_other_side_changed_inside", () => {
    const base = doc([ul("listaaa1", [li("itemaaa1", "a")]), p("aaaaaa01", "x")]);
    const ordered = ed(base, []).intoNode();
    (ordered.content[0] as (typeof ordered.content)[number]).type = "orderedList";
    const mine = repair(ordered);
    expect(mine.blocks()[0]?.type).toBe("orderedList");
    const elsewhere = ed(base, [text("aaaaaa01", "typed")]);
    expect(ok(base, mine, elsewhere).blocks()[0]?.type).toBe("orderedList");
    const inside = ed(base, [text("itemaaa1p", "typed")]);
    expect(conflicts(base, mine, inside)).toEqual([["listaaa1", "both_changed"]]);
  });
}
