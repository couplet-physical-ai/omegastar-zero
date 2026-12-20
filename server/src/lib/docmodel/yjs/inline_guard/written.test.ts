// The pure parts of `Written`: reasons, attr names, deleted ids and document order.
import { describe, expect, test } from "bun:test";
import { Node } from "../../model.ts";
import { Holds, KeptWhy, Shape, Written, attrOf, deleted, idsInOrder, reducedWhy } from "./written.ts";

function p(id: string | undefined, content: Node[] = []): Node {
  return Node.element("paragraph", id === undefined ? {} : { blockId: id }, content);
}

describe("written", () => {
  test("a reduced element's reason", () => {
    expect(reducedWhy(Holds.from(false), Shape.from(true))).toBe(KeptWhy.TooDeep);
    expect(reducedWhy(Holds.from(false), Shape.from(false))).toBe(KeptWhy.TooDeep);
    expect(reducedWhy(Holds.from(true), Shape.from(true))).toBe(KeptWhy.UnreadInline);
    expect(reducedWhy(Holds.from(true), Shape.from(false))).toBe(KeptWhy.UnreadBlock);
  });

  test("the attr a fix names", () => {
    expect(attrOf("attr `indent` reset")).toBe("indent");
    expect(attrOf("clamped")).toBe("clamped");
    expect(attrOf("a `b` c `d`")).toBe("b");
    expect(attrOf("`")).toBe("");
  });

  test("ids in document order, and the deleted ones", () => {
    const blocks = [p("aaaaaa", [Node.text("x")]), Node.element("blockquote", { blockId: "bbbbbb" }, [p("cccccc"), p(undefined)]), p("dddddd")];
    expect(idsInOrder(blocks)).toEqual(["aaaaaa", "bbbbbb", "cccccc", "dddddd"]);
    const next = Node.element("doc", {}, [p("dddddd"), Node.element("blockquote", {}, [p("aaaaaa")])]);
    expect(deleted(idsInOrder(blocks), next, [{ id: "cccccc", why: KeptWhy.UnreadInline }])).toEqual(["bbbbbb"]);
  });

  test("serde shape and equality", () => {
    const w = new Written([{ id: "a", why: KeptWhy.Unknown }], [{ id: "b", attr: "indent" }], ["c"]);
    expect(JSON.parse(JSON.stringify(w))).toEqual({
      kept: [{ id: "a", why: "unknown" }],
      attrs_replaced: [{ id: "b", attr: "indent" }],
      deleted: ["c"],
    });
    expect(w.eq(w.clone())).toBe(true);
    expect(w.eq(Written.default())).toBe(false);
    expect(JSON.parse(JSON.stringify(Written.default()))).toEqual({ kept: [], attrs_replaced: [], deleted: [] });
  });
});
