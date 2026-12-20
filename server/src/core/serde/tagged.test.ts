// Internally tagged enums (`#[serde(tag = "type")]`) from a sequence and with a tag that is not a string: what
// serde 1.0.230 / serde_json 1.0.157 accepted and refused. A refusal is always a `SerdeError` (422), never a throw.

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { parseJson } from "../json.ts";
import { deserializeJson, fromValue, SerdeError, serde, u32 } from "./index.ts";

/// `enum Kind { Flag, Text { max: Option<u32> }, List { items: Box<Kind> } }`, tagged by `type`.
const Kind: z.ZodType = serde(
  z.discriminatedUnion("type", [
    z.object({ type: z.literal("flag") }),
    z.object({ type: z.literal("text"), max: u32().nullish() }),
    z.object({ type: z.literal("list"), items: z.lazy(() => Kind) }),
  ]),
  { name: "Kind" },
);

/// `struct Field { #[serde(flatten)] kind: Kind, title: Option<String> }`: the kind reads buffered content.
const Field = serde(z.object({ kind: serde(Kind, { flatten: true }), title: z.string().nullish() }), { name: "Field" });

/// `ok` and the value, or the refusal's kind; anything else thrown fails the test.
function outcome(run: () => unknown): unknown {
  try {
    return { ok: run() };
  } catch (e) {
    if (e instanceof SerdeError) return e.kind;
    throw e;
  }
}

/// The refusal of a stored `Field`: its kind, path and text.
function refusal(input: string): [string, string, string] {
  try {
    fromValue(Field, parseJson(input));
  } catch (e) {
    const s = e as SerdeError;
    return [s.kind, s.path, s.message];
  }
  return ["ok", "", ""];
}

const text = (schema: z.ZodType, input: string) => outcome(() => deserializeJson(new TextEncoder().encode(input), schema));
const stored = (schema: z.ZodType, input: string) => outcome(() => fromValue(schema, parseJson(input)));

describe("internally tagged enums", () => {
  test("a unit variant from a sequence takes the tag alone; serde refused any element after it", () => {
    for (const read of [text, stored]) {
      expect(read(Kind, '["flag"]')).toEqual({ ok: { type: "flag" } });
      expect(read(Kind, '["flag",1]')).toBe("data");
      expect(read(Kind, '["flag",null]')).toBe("data");
      expect(read(Kind, '["list",["flag"]]')).toEqual({ ok: { type: "list", items: { type: "flag" } } });
      expect(read(Kind, '["list",["flag",1]]')).toBe("data");
      expect(read(Kind, '["text",7]')).toEqual({ ok: { type: "text", max: 7 } });
      expect(read(Kind, '["text",7,1]')).toBe("data");
      expect(read(Field, '{"type":"list","items":["flag"]}')).toEqual({ ok: { kind: { type: "list", items: { type: "flag" } } } });
      expect(read(Field, '{"type":"list","items":["flag",1]}')).toBe("data");
    }
  });

  test("a tag that is no variant's name is refused, whatever JSON it is", () => {
    const tags = ["18446744073709551615", "9007199254740993", "-9223372036854775809", "1.0", "-0", "1e400", "true", "null", "[]", "{}"];
    for (const read of [text, stored]) {
      for (const tag of tags) {
        // `1e400` is not JSON a `Value` holds (serde_json: number out of range).
        const want = tag === "1e400" ? (read === text ? "syntax" : undefined) : "data";
        if (want === undefined) continue;
        expect([tag, read(Kind, `{"type":${tag}}`)]).toEqual([tag, want]);
        expect([tag, read(Kind, `[${tag}]`)]).toEqual([tag, want]);
        expect([tag, read(Field, `{"type":${tag}}`)]).toEqual([tag, want]);
      }
    }
  });

  test("buffered content (a flattened field) also takes a variant's index; a body or a Value does not", () => {
    expect(stored(Field, '{"type":0}')).toEqual({ ok: { kind: { type: "flag" } } });
    expect(stored(Field, '{"type":2,"items":{"type":1}}')).toEqual({ ok: { kind: { type: "list", items: { type: "text" } } } });
    expect(stored(Field, '{"type":3}')).toBe("data");
    expect(stored(Field, '{"type":-1}')).toBe("data");
    expect(text(Kind, '{"type":0}')).toBe("data");
    expect(stored(Kind, '{"type":0}')).toBe("data");
  });

  test("a refused tag is a data error at the place the buffering started", () => {
    expect(refusal('{"type":18446744073709551615}')).toEqual(["data", "", "variant index 18446744073709551615 is out of range; there are 3 variants"]);
    expect(refusal('{"type":-1}').slice(0, 2)).toEqual(["data", ""]);
    expect(refusal('{"type":1.0}').slice(0, 2)).toEqual(["data", ""]);
    expect(refusal('{"type":"nope"}')).toEqual(["data", "", "`nope` is not a known variant; known variants: `flag`, `text`, `list`"]);
    expect(refusal('{"type":"list","items":["flag",1]}')).toEqual(["data", "", "expected no elements after the tag, got 1"]);
  });
});
