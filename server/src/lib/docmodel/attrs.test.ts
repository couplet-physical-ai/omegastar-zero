import { describe, expect, test } from "bun:test";
import { Check, check, lengthOff, refusal, urlOkFor, wrongLength } from "./attrs.ts";
import { JsonFloat } from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import { schema } from "./schema.ts";
import type { AttrSpec } from "./schema.ts";

function spec(node: string, attr: string): AttrSpec {
  const s = schema();
  const a = s.node(node)?.[1].attr(attr) ?? s.mark(node)?.[1].attr(attr);
  if (a === undefined) throw new Error(`${node}.${attr}`);
  return a;
}

const isOk = (c: Check): boolean => c.kind === "Ok";
const isBad = (c: Check): boolean => c.kind === "Bad";

const attrs = (v: Json): JsonObject => ({ colspan: new JsonFloat(2.0), colwidth: v });

describe("attrs", () => {
  test("checks_mirror_the_editor", () => {
    expect(Check.eq(check(spec("heading", "level"), 3), Check.Ok(3))).toBe(true);
    expect(isBad(check(spec("heading", "level"), 9))).toBe(true);
    expect(isBad(check(spec("heading", "level"), null))).toBe(true);
    expect(isBad(check(spec("paragraph", "blockId"), "a b c d"))).toBe(true);
    expect(isBad(check(spec("paragraph", "blockId"), "abc"))).toBe(true);
    expect(isBad(check(spec("tableCell", "background"), "red;}x"))).toBe(true);
    expect(isOk(check(spec("tableCell", "colwidth"), [100, 200]))).toBe(true);
    expect(isBad(check(spec("date", "date"), "2026-13-01"))).toBe(true);
    expect(isOk(check(spec("image", "attachmentId"), "019a8f2e-7c1d-7a3b-9c2e-0123456789AB"))).toBe(true);
    expect(isOk(check(spec("image", "width"), new JsonFloat(200)))).toBe(true);
    expect(isBad(check(spec("image", "width"), 200.5))).toBe(true);
  });

  test("urls_are_checked_as_given", () => {
    expect(check(spec("link", "href"), "javascript:alert(1)")).toEqual(Check.Sanitized(null));
    expect(check(spec("link", "href"), " https://x.io/ ")).toEqual(Check.Sanitized(null));
    expect(check(spec("link", "href"), "/relative")).toEqual(Check.Ok("/relative"));
    expect(check(spec("link", "href"), "//evil.io/")).toEqual(Check.Sanitized(null));
    expect(check(spec("image", "src"), "/relative")).toEqual(Check.Sanitized(null));
    expect(check(spec("embed", "url"), "#b-x")).toEqual(Check.Sanitized(null));
    expect(urlOkFor("link", "href", "#b-x") && !urlOkFor("image", "src", "#b-x")).toBe(true);
    const secret = "https://user:pass@host.example/p?sig=SECRET";
    expect(refusal("image", `${secret} x`)).toBe("image https://host.example: a space, control character or backslash");
    expect(refusal("link", "javascript:alert(1)")).toBe("link javascript:: a scheme that is not allowed");
    expect(refusal("image", "data:image/png;base64,AAAA")).toBe("image data:: a scheme that is not allowed");
    expect(refusal("card", "//evil.example/x")).toBe("card (no scheme): not an absolute URL");
    expect(refusal("link", secret)).toBe("link https://host.example: a user name or password in the URL");
  });

  test("integers_are_js_safe", () => {
    const size = spec("file", "size");
    expect(isOk(check(size, 9_007_199_254_740_991))).toBe(true);
    expect(isBad(check(size, 9_007_199_254_740_992))).toBe(true);
    expect(isBad(check(size, 2 ** 64))).toBe(true);
    expect(isBad(check(size, new JsonFloat(9.007_199_254_740_992e15)))).toBe(true);
    expect(isBad(check(spec("tableCell", "colwidth"), [9_007_199_254_740_992]))).toBe(true);
  });

  test("colwidth_length_follows_colspan", () => {
    const cw = spec("tableHeader", "colwidth");
    expect(isOk(check(cw, Array.from<Json>({ length: 1000 }).fill(10)))).toBe(true);
    expect(isBad(check(cw, Array.from<Json>({ length: 1001 }).fill(10)))).toBe(true);
    expect(!wrongLength(cw, attrs([0, 120])) && !wrongLength(cw, attrs(null))).toBe(true);
    expect(wrongLength(cw, attrs([120])) && wrongLength(cw, attrs([]))).toBe(true);
    const found = schema().node("tableHeader");
    if (found === undefined) throw new Error("tableHeader");
    expect(lengthOff(found[1].attrs, attrs([1, 2, 3]))?.name).toBe("colwidth");
  });
});
