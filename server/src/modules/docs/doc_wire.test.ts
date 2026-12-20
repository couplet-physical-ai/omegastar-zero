import { describe, expect, test } from "bun:test";

import { F64, jsonText } from "../../core/index.ts";
import { Doc, Mark, Node, fromMarkdown } from "../../lib/docmodel/index.ts";

import { docFromWire, docWire } from "./doc_wire.ts";

// The document read back from `doc`'s wire, checked equal to `doc` as a tree and as serde's JSON text.
function crossed(doc: Doc): Doc {
  const back = docFromWire(docWire(doc));
  expect(back.root().eq(doc.root())).toBe(true);
  expect(jsonText(back.toJson())).toBe(jsonText(doc.toJson()));
  return back;
}

describe("documents between threads", () => {
  test("floats, big integers and a __proto__ key cross unchanged", () => {
    const attrs = { width: new F64(50), neg: new F64(-0), big: JSON.rawJSON("9007199254740993"), list: [new F64(1)] };
    const proto: Record<string, unknown> = {};
    Object.defineProperty(proto, "__proto__", { value: new F64(2), enumerable: true, writable: true, configurable: true });
    const odd = new Doc(
      new Node("doc", {}, [
        new Node("paragraph", { ...attrs, nested: proto } as never, [
          new Node("text", {}, [], [new Mark("link", { n: new F64(3) } as never)], "x"),
        ]),
      ]),
    );
    const para = crossed(odd).root().content[0] as Node;
    expect(para.attrs["width"]).toBeInstanceOf(F64);
    expect(Object.is((para.attrs["neg"] as F64).value, -0)).toBe(true);
    expect(jsonText(para.attrs["big"])).toBe("9007199254740993");
    expect((para.attrs["list"] as unknown[])[0]).toBeInstanceOf(F64);
    expect(Object.hasOwn(para.attrs["nested"] as object, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(para.attrs["nested"])).toBe(Object.prototype);
    expect((para.content[0] as Node).marks[0]?.attrs["n"]).toBeInstanceOf(F64);
  });

  test("a markdown document crosses unchanged", () => {
    crossed(fromMarkdown("# Plan\n\n**bold** and [link](https://example.org) words\n\n- one\n- two\n\n> quote `code`"));
  });

  test("plain values cross unchanged", () => {
    const attrs = {
      a: 1,
      b: 0,
      c: 1.5,
      d: "s",
      e: null,
      f: true,
      g: { value: 1 },
      h: { rawJSON: "1" },
      i: [],
      j: 2 ** 40,
      k: -5,
      l: -2.25,
      m: [{ n: [1, "two", null] }],
    };
    const para = crossed(new Doc(new Node("doc", {}, [new Node("paragraph", attrs as never)]))).root().content[0] as Node;
    expect(para.attrs).toEqual(attrs as never);
    expect(para.attrs["g"]).not.toBeInstanceOf(F64);
  });

  test("the wire owns its buffer exactly", () => {
    const wire = docWire(fromMarkdown("words"));
    expect(wire.byteOffset).toBe(0);
    expect(wire.buffer.byteLength).toBe(wire.byteLength);
  });
});
