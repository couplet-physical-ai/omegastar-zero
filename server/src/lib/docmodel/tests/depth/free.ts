// A cut is never silent (`repairFull`, `Damage.cut`) and freeing deep input never recurses in the library.
import { expect, test } from "bun:test";
import * as Y from "yjs";
import * as json from "../../json.ts";
import { FRAGMENT, Node, readFull, renderPage, repair, repairFull } from "../../index.ts";
import { DEEP, assertBounded, chain, depth, lvl, nestedAny, para, small } from "./mod.ts";

/** A `doc` holding `levels` nested blockquotes (block ids `lvl<i>` from the top) around a "deep" paragraph. */
function deepNode(levels: number): Node {
  let n = Node.element("paragraph", {}, [Node.text("deep", [])]);
  for (let i = levels - 1; i >= 0; i--) {
    n = Node.element("blockquote", { blockId: lvl(i) }, [n]);
  }
  return Node.element("doc", {}, [n]);
}

/** "top", then a paragraph whose attr `x` and whose text formatting (`bold`) each hold `n` nested arrays. */
function valued(n: number): [Y.Doc, Y.XmlFragment] {
  const y = new Y.Doc();
  const f = y.getXmlFragment(FRAGMENT);
  y.transact(() => {
    para(f, "toppara001", "top");
    const p = para(f, "valuedpara", "v");
    p.setAttribute("x", nestedAny(n) as never);
    const xt = p.firstChild;
    if (xt instanceof Y.XmlText) {
      xt.insert(1, "w", { bold: nestedAny(n) });
    }
  });
  return [y, f];
}

export function tests(): void {
  test("repair_cut_is_reported_as_cut", () => {
    small(() => {
      const full = repairFull(deepNode(DEEP));
      expect(full.wasCut()).toBe(true);
      expect(full.damage.cut, "the first node past 97 levels (doc = 1)").toBe("lvl0000096");
      assertBounded("repair_full", full.doc);
      expect(depth(full.doc.root())).toBe(depth(repair(deepNode(DEEP)).root()));
    });
  });

  test("a_read_whose_repair_cut_nothing_has_no_cut", () => {
    small(() => {
      const full = repairFull(deepNode(40));
      expect(full.damage.cut).toBeUndefined();
      const [, f] = chain(DEEP, ["blockquote"]);
      const read = readFull(f);
      expect(read.damage.cut, "the reader stops at MAX_DEPTH: nothing reaches the repair cut").toBeUndefined();
      expect(read.damage.unreadable.size > 0, "the deep part is reported as unreadable instead").toBe(true);
      expect(renderPage(f).wasCut()).toBe(false);
    });
  });

  test("values_nested_129_in_an_attr_and_a_format_read_and_drop", () => {
    small(() => {
      const [, f] = valued(129);
      const read = readFull(f);
      const p = read.doc.blocks()[1] as Node;
      expect(p.plainText()).toBe("vw");
      expect(!json.has(p.attrs, "x") && p.content.every((c) => c.marks.every((m) => json.size(m.attrs) === 0))).toBe(
        true,
      );
    });
  });

  test("a_10000_nested_attr_value_reads_and_its_read_drops", () => {
    small(() => {
      const [, f] = valued(DEEP);
      const read = readFull(f);
      expect(read.doc.blocks()[1]?.plainText()).toBe("vw");
    });
  });
}
