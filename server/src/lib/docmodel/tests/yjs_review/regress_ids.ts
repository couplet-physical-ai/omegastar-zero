// Review-1 repros for ids held by unread elements (finding 9): a new block never takes one, and the ids
// `apply_ops` reports are the ids the blocks read back with.
import { describe, test } from "bun:test";
import * as Y from "yjs";
import { FRAGMENT, readFull, readY, validate } from "../../index.ts";
import type { Json } from "../../json.ts";
import { apply, write } from "./harness.ts";
import { check, checkDocEq } from "./mod.ts";
import { p, parseOps } from "./regress.ts";

/** [linkCard without url (unreadable, id lcbad00001), paragraph p1aaaaaaaa]. */
function damaged(): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    const lc = new Y.XmlElement("linkCard");
    f.push([lc]);
    lc.setAttribute("blockId", "lcbad00001");
    const para = new Y.XmlElement("paragraph");
    f.push([para]);
    para.setAttribute("blockId", "p1aaaaaaaa");
    para.push([new Y.XmlText("first")]);
  });
  return [y, f];
}

export function registerTests(): void {
  describe("regress_ids", () => {
    test("r9_an_inserted_block_never_takes_an_unread_blocks_id", () => {
      const [, f] = damaged();
      const ops = parseOps([{ op: "append", blocks: [p("lcbad00001", "mine")] }]);
      const a = apply(f, ops);
      const first = a.blockIds[0] as string;
      check(first !== "lcbad00001", () => "the new block took the unread block's id");
      const read = readFull(f);
      check(read.damage.unreadable.has("lcbad00001"), () => "the link card keeps its id");
      const got = read.doc.findBlock(first)?.plainText();
      check(got === "mine", () => `got ${String(got)}`);
      const next = parseOps([{ op: "replace_text", block_id: first, find: "mine", replace: "MINE" }]);
      try {
        apply(f, next);
      } catch (e) {
        throw new Error(`the reported id addresses the block: ${String(e)}`, { cause: e });
      }
    });

    test("r8_a_written_block_with_an_unread_blocks_id_gets_a_fresh_one", () => {
      const [, f] = damaged();
      const read = readFull(f);
      const v = read.doc.toJson();
      const blocks = v.content;
      if (Array.isArray(blocks)) blocks.push(p("lcbad00001", "new paragraph"));
      const next = validate(v as Json);
      write(f, next);
      const back = readFull(f);
      check(back.damage.unreadable.has("lcbad00001"), () => "the unread link card keeps its id");
      const newId = back.doc
        .blocks()
        .find((b) => b.plainText() === "new paragraph")
        ?.blockId();
      check(newId !== undefined && newId !== "lcbad00001", () => `new id ${String(newId)}`);
      checkDocEq(readY(f), back.doc, () => "the fresh id is stored: re-reads are stable");
    });
  });
}
