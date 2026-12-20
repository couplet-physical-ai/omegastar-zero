import { describe, expect, test } from "bun:test";
import { MAX_SAFE_INTEGER } from "../attrs.ts";
import * as json from "../json.ts";
import { JsonFloat } from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { schema } from "../schema.ts";
import type { AttrSpec } from "../schema.ts";
import { Clean, clean, cleanAttrsNoted } from "./clean.ts";
import { Found } from "./tally.ts";

function spec(node: string, attr: string): AttrSpec {
  const s = schema();
  const found = s.node(node)?.[1].attr(attr) ?? s.mark(node)?.[1].attr(attr);
  if (found === undefined) throw new Error(`${node}.${attr}`);
  return found;
}

const reset = (a: string): [string, string] => [a, "reset"];

describe("repair::clean::tests", () => {
  test("numbers_clamp_and_the_rest_resets", () => {
    const level = spec("heading", "level");
    expect(clean(level, 9)).toEqual(Clean.Clamped(6));
    expect(clean(level, 0)).toEqual(Clean.Clamped(1));
    expect(clean(level, new JsonFloat(-1e300))).toEqual(Clean.Clamped(1));
    expect(clean(level, 2.5)).toEqual(Clean.Reset(1));
    expect(clean(level, "3")).toEqual(Clean.Reset(1));
    expect(clean(level, 3)).toEqual(Clean.Kept(3));
    expect(clean(spec("tableCell", "colspan"), 99_999_999)).toEqual(Clean.Clamped(1000));
    expect(clean(spec("tableCell", "colspan"), json.parse("18446744073709551615"))).toEqual(
      Clean.Clamped(1000),
    );
    expect(clean(spec("file", "size"), new JsonFloat(1e20))).toEqual(Clean.Clamped(MAX_SAFE_INTEGER));
    expect(clean(spec("column", "width"), 95.5)).toEqual(Clean.Clamped(90));
    expect(clean(spec("column", "width"), "50%")).toEqual(Clean.Reset(null));
    const cw = spec("tableCell", "colwidth");
    expect(clean(cw, [-1, 20000, 300])).toEqual(Clean.Clamped([0, 10000, 300]));
    expect(clean(cw, [0, 120])).toEqual(Clean.Kept([0, 120]));
    expect(clean(cw, Array.from({ length: 1001 }, () => 20000 as Json))).toEqual(Clean.Reset(null));
    expect(clean(cw, [100, 1.5])).toEqual(Clean.Reset(null));
    expect(clean(cw, [100, "x"])).toEqual(Clean.Reset(null));
    expect(clean(spec("paragraph", "textAlign"), "left;position:fixed")).toEqual(Clean.Reset(null));
    expect(clean(spec("link", "href"), "javascript:x")).toEqual(Clean.Reset(null));
  });

  test("nul_leaves_strings_but_refuses_urls", () => {
    const code = [spec("codeBlock", "title").clone(), spec("codeBlock", "language").clone()];
    const given: JsonObject = { title: "a\0b", language: "rs\0" };
    let found = new Found();
    let out = cleanAttrsNoted(code, given, found);
    expect([out.title, out.language, found.nul]).toEqual(["ab", "rs", 2]);
    const given2: JsonObject = { href: "https://a\0.example" };
    found = new Found();
    out = cleanAttrsNoted([spec("link", "href").clone()], given2, found);
    expect([out.href, found.nul, found.reset.length]).toEqual([null, 0, 1]);
  });

  test("colwidth_of_the_wrong_length_resets_once", () => {
    const cell = schema().node("tableCell");
    if (cell === undefined) throw new Error("tableCell");
    const run = (colspan: Json, colwidth: Json): [Json, Json, [string, string][]] => {
      const given: JsonObject = { colspan, colwidth };
      const found = new Found();
      const out = cleanAttrsNoted(cell[1].attrs, given, found);
      return [out.colspan as Json, out.colwidth as Json, found.reset];
    };
    expect(run(2, [0, 120])).toEqual([2, [0, 120], []]);
    expect(run(2, [99_999])).toEqual([2, null, [reset("colwidth")]]);
    const clamped: [string, string] = ["colspan", "clamped"];
    expect(run(5000, [100, 100])).toEqual([1000, null, [clamped, reset("colwidth")]]);
    expect(run(1, [])).toEqual([1, null, [reset("colwidth")]]);
    expect(run("x", [7])).toEqual([1, [7], [reset("colspan")]]);
  });
});
