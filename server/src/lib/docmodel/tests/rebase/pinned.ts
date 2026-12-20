// The overseer's pinned rules, one named test each (unread content: `unread.ts`).
import { expect, test } from "bun:test";
import { BlockConflict, ConflictKind, MarkdownOpts, RebaseConflict, fromMarkdownOnto, toMarkdownWith } from "../../index.ts";
import type { Json } from "../../index.ts";
import { type Op, newChild } from "./edits.ts";
import { conflicts, del, doc, ed, ins, j, li, mv, ok, p, rebase, replacen, text, ul } from "./hand.ts";

function attr(id: string, key: string, value: Json): Op {
  return { kind: "Attr", id, key, value };
}

export function tests(): void {
  /**
   * Pinned 1: typist inserts survive, as do deletions of blocks the agent did not change.
   * Typist moves keep those blocks at their positions in the current page.
   */
  test("what_only_the_typist_did_survives", () => {
    const base = doc([
      p("aaaaaa01", "1"),
      p("aaaaaa02", "2"),
      p("aaaaaa03", "3"),
      p("aaaaaa04", "4"),
      ul("listaaa1", [li("itemaaa1", "a")]),
    ]);
    const typed = [
      ins(undefined, "aaaaaa01", "typistnew"),
      del("aaaaaa02"),
      mv("aaaaaa03", "itemaaa1", "itemaaa1p"),
    ];
    const current = ed(base, typed);
    const mine = ed(base, [text("aaaaaa04", "4 by agent")]);
    const got = ok(base, mine, current);
    expect(j(got)).toEqual(j(ed(current, [text("aaaaaa04", "4 by agent")])));
    expect(got.findBlock("typistnew") !== undefined && got.findBlock("aaaaaa02") === undefined).toBe(true);
    const item = got.findBlock("itemaaa1");
    if (item === undefined) throw new Error("item");
    expect(item.content[1]?.blockId(), "moved by the typist, kept there").toBe("aaaaaa03");
  });

  /** Pinned 3: base == current gives exactly what the server writes today (JSON: mine; markdown: the merge). */
  test("base_equal_to_current_is_the_two_way_result", () => {
    const base = doc([p("aaaaaa01", "one"), ul("listaaa1", [li("itemaaa1", "a"), li("itemaaa2", "b")])]);
    const mine = ed(base, [text("itemaaa2p", "b2"), del("aaaaaa01"), ins(undefined, undefined, "agentnew1")]);
    const r = rebase(base, mine, base);
    expect("ok" in r ? j(r.ok) : r).toEqual(j(mine));
    const md = toMarkdownWith(base, { ...MarkdownOpts.default(), blockIds: true });
    const merged = fromMarkdownOnto(base, `${replacen(md, "one", "uno")}\n\nA new closing paragraph.\n`);
    const r2 = rebase(base, merged, base);
    expect("ok" in r2 ? j(r2.ok) : r2).toEqual(j(merged));
  });

  /** Pinned 4: attribute-only changes are changes to their block; a conflict needs both sides on the same block. */
  test("attribute_only_changes_count", () => {
    const task = {
      type: "taskList",
      attrs: { blockId: "tasklst1" },
      content: [{ type: "taskItem", attrs: { blockId: "taskitm1", checked: false }, content: [p("taskpar1", "do it")] }],
    };
    const panel = { type: "panel", attrs: { blockId: "panelaa1", kind: "info" }, content: [p("panelpa1", "x")] };
    const head = { type: "heading", attrs: { blockId: "headaaa1", level: 1 }, content: [{ type: "text", text: "H" }] };
    const base = doc([head, task, panel]);
    const mine = ed(base, [
      attr("headaaa1", "level", 2),
      attr("taskitm1", "checked", true),
      attr("panelaa1", "kind", "warning"),
    ]);
    const current = ed(base, [text("taskpar1", "do it now"), text("panelpa1", "x typed")]);
    const got = ok(base, mine, current);
    expect(j(got)).toEqual(
      j(
        ed(current, [
          attr("headaaa1", "level", 2),
          attr("taskitm1", "checked", true),
          attr("panelaa1", "kind", "warning"),
        ]),
      ),
    );
    const typedHead = ed(base, [text("headaaa1", "H typed")]);
    expect(conflicts(base, mine, typedHead)).toEqual([["headaaa1", "both_changed"]]);
    const otherKind = ed(base, [attr("panelaa1", "kind", "error")]);
    expect(conflicts(base, mine, otherKind)).toEqual([["panelaa1", "both_changed"]]);
    const typistLevel = ed(base, [attr("headaaa1", "level", 3)]);
    const elsewhere = ed(base, [text("panelpa1", "agent")]);
    expect(j(ok(base, elsewhere, typistLevel))).toEqual(j(ed(typistLevel, [text("panelpa1", "agent")])));
  });

  /** Pinned 5: the hint says what to do next; the wire shape is stable. */
  test("conflict_hint_and_wire_shape", () => {
    const e = new RebaseConflict([new BlockConflict("aaaaaa01", ConflictKind.AnchorGone)]);
    const hint = e.hint();
    for (const want of ["re-read the page", "redo your change", "aaaaaa01", "apply_doc_ops"]) {
      expect(hint.includes(want), hint).toBe(true);
    }
    expect(e.toString().includes("aaaaaa01")).toBe(true);
    expect(e.blockIds()).toEqual(["aaaaaa01"]);
    const wire = JSON.parse(JSON.stringify(e)) as Json;
    expect(wire).toEqual({ conflicts: [{ block_id: "aaaaaa01", kind: "anchor_gone" }] });
    const many = new RebaseConflict(
      Array.from(
        { length: 20 },
        (_, i) => new BlockConflict(`block${String(i).padStart(4, "0")}`, ConflictKind.BothChanged),
      ),
    );
    expect(many.hint().includes("and 12 more")).toBe(true);
  });

  test("deletions_against_changes", () => {
    const base = doc([p("aaaaaa01", "1"), ul("listaaa1", [li("itemaaa1", "a"), li("itemaaa2", "b")])]);
    const typedInList = ed(base, [text("itemaaa2p", "b typed")]);
    const agentDropsList = ed(base, [del("listaaa1")]);
    expect(conflicts(base, agentDropsList, typedInList)).toEqual([["listaaa1", "deleted_changed"]]);
    const addedItem = ed(base, [
      { kind: "Insert", parent: "listaaa1", after: undefined, node: newChild("bulletList", "typistitm", "t") },
    ]);
    expect(conflicts(base, agentDropsList, addedItem)).toEqual([["listaaa1", "deleted_changed"]]);
    const agentEdits = ed(base, [text("itemaaa1p", "a by agent")]);
    const typistDropsList = ed(base, [del("listaaa1")]);
    expect(conflicts(base, agentEdits, typistDropsList)).toEqual([["itemaaa1p", "changed_deleted"]]);
    const untouched = ed(base, [text("aaaaaa01", "agent")]);
    expect(j(ok(base, agentDropsList, untouched))).toEqual(j(ed(untouched, [del("listaaa1")])));
  });
}
