import { describe, expect, test } from "bun:test";

import { OmzError, f64, jsonText, parseJson } from "../../../core/index.ts";
import type { Json, JsonObject } from "../../../lib/docmodel/index.ts";
import { MAX_QUOTE_BYTES, MAX_QUOTE_CHARS, check } from "./anchors.ts";

function at(client: number, clock: number): Json {
  return { type: null, tname: null, item: { client, clock, x: 1 }, assoc: 0 };
}

function refusal(anchor: Json): OmzError {
  try {
    check(anchor);
  } catch (error) {
    if (error instanceof OmzError) {
      return error;
    }
    throw error;
  }
  throw new Error("the anchor was accepted");
}

function code(anchor: Json): string {
  return refusal(anchor).body().error.message;
}

function ok(anchor: Json): boolean {
  try {
    check(anchor);
    return true;
  } catch {
    return false;
  }
}

function base(): JsonObject {
  return { start: at(1, 1), end: at(1, 2), quote: "q" };
}

function withKey(key: string, value: Json): JsonObject {
  const anchor = base();
  anchor[key] = value;
  return anchor;
}

const U32_MAX = 4_294_967_295;

/** An anchor whose `end` id carries an extra `x` (dropped from the stored copy, counted in the size cap). */
function sized(x: Json): JsonObject {
  const anchor = base();
  anchor["end"] = { item: { client: 1, clock: 2, x }, type: null };
  return anchor;
}

describe("anchors", () => {
  test("an anchor is stored with ids cut to client and clock", () => {
    const sent = { start: at(7, 3), end: null, quote: "hello", blockId: "b7Kq_x", offset: 4 };
    const stored = check(sent);
    expect(stored).toEqual({
      start: { type: null, tname: null, item: { client: 7, clock: 3 }, assoc: 0 },
      end: null,
      quote: "hello",
      blockId: "b7Kq_x",
      offset: 4,
    });
    const root = { start: { tname: "default", assoc: -1 }, end: { type: { client: 1, clock: 0 } }, quote: "" };
    expect(check(root)).toEqual(root);
    const partial = { start: { type: { client: 1 } }, end: null, quote: "" };
    expect(ok(partial)).toBe(false);
  });

  test("the shape and positions are checked", () => {
    expect(code([])).toBe("anchor must be an object {start, end, quote}");
    expect(code(withKey("color", 1)).startsWith("anchor.color is not an anchor key")).toBe(true);
    expect(code(withKey("start", 3)).startsWith("anchor.start must be")).toBe(true);
    expect(code(withKey("end", at(9_007_199_254_740_992, 0))).startsWith("anchor.end must be")).toBe(true);
    expect(ok(withKey("end", at(9_007_199_254_740_991, U32_MAX)))).toBe(true);
    expect(code(withKey("end", at(1, U32_MAX + 1))).startsWith("anchor.end must be")).toBe(true);
    expect(code(withKey("start", { tname: "other" })).startsWith("anchor.start must be")).toBe(true);
    expect(code(withKey("start", { assoc: 0 })).startsWith("anchor.start must be")).toBe(true);
    expect(code(withKey("start", { tname: "default", assoc: "x" })).startsWith("anchor.start")).toBe(true);
    expect(code(withKey("start", { tname: "default", z: 1 })).startsWith("anchor.start")).toBe(true);
    const missing = base();
    delete missing["quote"];
    expect(code(missing)).toBe("anchor.quote is required");
  });

  test("quotes are capped in characters and bytes", () => {
    expect(code(withKey("quote", 5)).startsWith("anchor.quote must be")).toBe(true);
    expect(ok(withKey("quote", "a".repeat(MAX_QUOTE_CHARS)))).toBe(true);
    expect(code(withKey("quote", "a".repeat(MAX_QUOTE_CHARS + 1))).startsWith("anchor.quote")).toBe(true);
    const wide = "😀".repeat(MAX_QUOTE_BYTES / 4 + 1);
    expect(code(withKey("quote", wide)).startsWith("anchor.quote")).toBe(true);
    expect(ok(withKey("quote", "😀".repeat(MAX_QUOTE_BYTES / 4)))).toBe(true);
    expect(ok(withKey("quote", "é".repeat(MAX_QUOTE_CHARS)))).toBe(true);
  });

  test("block ids and offsets are checked", () => {
    expect(code(withKey("blockId", "short")).startsWith("anchor.blockId")).toBe(true);
    expect(ok(withKey("blockId", "a".repeat(64)))).toBe(true);
    expect(ok(withKey("blockId", "a-b_c1"))).toBe(true);
    expect(code(withKey("blockId", "a".repeat(65))).startsWith("anchor.blockId")).toBe(true);
    expect(code(withKey("blockId", "abc def")).startsWith("anchor.blockId")).toBe(true);
    expect(code(withKey("offset", -1)).startsWith("anchor.offset")).toBe(true);
    expect(ok(withKey("offset", U32_MAX))).toBe(true);
    expect(code(withKey("offset", U32_MAX + 1)).startsWith("anchor.offset")).toBe(true);
  });

  test("a large anchor is refused whole", () => {
    const big = withKey("quote", "x".repeat(1900));
    const huge: JsonObject = { ...big };
    for (const key of ["s1", "s2", "s3", "s4", "s5"]) {
      huge[key] = "y".repeat(1900);
    }
    expect(code(huge)).toBe("anchor is at most 8 KiB serialized");
    expect(ok(big)).toBe(true);
    expect(refusal(huge).status()).toBe(422);
    let edge = withKey("pad", "");
    const pad = 8192 - Buffer.byteLength(jsonText(edge), "utf8");
    edge = withKey("pad", "y".repeat(pad));
    expect(Buffer.byteLength(jsonText(edge), "utf8")).toBe(8192);
    expect(code(edge).startsWith("anchor.pad is not an anchor key")).toBe(true);
  });

  // Not in the Rust. A serde_json float such as `1.0` (core `F64`) is never an integer.
  // `as_u64` and `as_i64` give None for it. Floats count with serde's text in the size cap.
  // The canonical copy keeps keys in BTreeMap order.
  test("integral floats are not integers and keep their text", () => {
    expect(code(withKey("offset", f64(1))).startsWith("anchor.offset")).toBe(true);
    expect(code(withKey("end", { type: { client: f64(1), clock: 0 } })).startsWith("anchor.end")).toBe(true);
    expect(code(withKey("end", { tname: "default", assoc: f64(0) })).startsWith("anchor.end")).toBe(true);
    const sent = parseJson(
      '{"quote":"q","end":null,"start":{"assoc":0,"item":{"x":1.0,"clock":2,"client":1},"type":null}}',
    ) as Json;
    expect(jsonText(check(sent))).toBe(
      '{"end":null,"quote":"q","start":{"assoc":0,"item":{"client":1,"clock":2},"type":null}}',
    );
    const room = 8192 - Buffer.byteLength(jsonText(sized(1)), "utf8");
    const filled = (x: Json): JsonObject => {
      const anchor = sized(x);
      anchor["quote"] = "q".repeat(room + 1);
      return anchor;
    };
    expect(Buffer.byteLength(jsonText(filled(1)), "utf8")).toBe(8192);
    expect(ok(filled(1))).toBe(false);
    expect(code(filled(1)).startsWith("anchor.quote")).toBe(true);
    expect(code(filled(f64(1)))).toBe("anchor is at most 8 KiB serialized");
  });
});
