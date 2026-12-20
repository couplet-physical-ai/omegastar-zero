import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { decodeCursor, encodeCursor } from "../page.ts";
import {
  bool,
  datetime,
  deserializeForm,
  deserializeJson,
  deserializeJsonText,
  deserializeQuery,
  i64,
  jsonPosition,
  parseDateTime,
  parseDateTimeDb,
  queryFromUri,
  serde,
  SerdeError,
  u8,
  u32,
  usize,
  uuid,
} from "./index.ts";

const enc = (text: string) => new TextEncoder().encode(text);

function error(run: () => unknown): SerdeError {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return e;
    throw e;
  }
  throw new Error("no error");
}

describe("json bodies", () => {
  test("Value fields keep serde's Value shapes", () => {
    const body = deserializeJson(enc('{"data":{"b":7.0,"a":1,"n":12345678901234567890}}'), z.object({ data: z.unknown() }));
    expect(JSON.stringify(body)).toBe('{"data":{"a":1,"b":7.0,"n":12345678901234567890}}');
  });

  test("typed numbers are plain numbers", () => {
    const body = deserializeJson(enc('{"a":7.0,"b":5}'), z.object({ a: z.number(), b: u32() }));
    expect(body).toEqual({ a: 7, b: 5 });
  });

  test("errors carry kind and path; syntax errors line and column", () => {
    const e = error(() => deserializeJson(enc('{"a":\n {"b": "x"}}'), z.object({ a: z.object({ b: u32() }) })));
    expect(e.message).toStartWith("a.b: ");
    expect([e.kind, e.path]).toEqual(["data", "a.b"]);
    const s = error(() => deserializeJson(enc("{"), z.object({})));
    expect([s.kind, s.line, s.column]).toEqual(["eof", 1, 1]);
    const t = error(() => deserializeJson(enc("{} x"), z.object({})));
    expect([t.kind, t.line, t.column]).toEqual(["syntax", 1, 4]);
  });

  test("missing fields come after the input's own errors, in field order", () => {
    const schema = z.object({ a: z.string(), b: z.string(), c: u8() });
    expect(error(() => deserializeJson(enc('{"c":300}'), schema)).path).toBe("c");
    const missing = error(() => deserializeJson(enc('{"c":3}'), schema));
    expect([missing.kind, missing.path, missing.message]).toEqual(["data", "", "`a` is required"]);
    const e = error(() => deserializeJson(enc('{"message":null}'), z.object({ message: z.string() })));
    expect([e.kind, e.path]).toEqual(["data", "message"]);
  });

  test("Option: missing and null are undefined; a double option keeps null", () => {
    const schema = z.object({ a: u32().nullish(), b: serde(uuid().nullish(), { doubleOption: true }) });
    expect(deserializeJson(enc("{}"), schema)).toEqual({});
    expect(deserializeJson(enc('{"a":null,"b":null}'), schema)).toEqual({ b: null });
    expect("a" in deserializeJson(enc('{"a":null}'), schema)).toBe(false);
  });

  test("defaults: zod defaults and Rust's Default", () => {
    const schema = z.object({ a: u32().default(7), b: serde(z.string(), { default: true }), c: serde(z.array(u32()), { default: true }) });
    expect(deserializeJson(enc("{}"), schema)).toEqual({ a: 7, b: "", c: [] });
    expect(error(() => deserializeJson(enc('{"b":null}'), schema)).path).toBe("b");
  });

  test("transforms run on the result", () => {
    const schema = z.object({ n: u32().transform((n) => n * 2) });
    expect(deserializeJson(enc('{"n":4}'), schema)).toEqual({ n: 8 });
  });

  test("deny_unknown_fields refuses unknown fields; unknown variants are data errors", () => {
    const schema = serde(z.strictObject({ id: uuid(), kind: z.enum(["page", "inline"]) }), { name: "New" });
    expect(error(() => deserializeJson(enc('{"x":1}'), schema)).kind).toBe("data");
    const variant = error(() => deserializeJson(enc('{"kind":"thread"}'), schema));
    expect([variant.kind, variant.path]).toEqual(["data", "kind"]);
    expect(variant.message).toStartWith("kind: `thread` ");
  });

  test("a struct may come as an array", () => {
    const schema = z.object({ name: z.string(), description: serde(z.string(), { default: true }), permissions: z.array(z.string()) });
    expect(deserializeJson(enc('["auditor","",[]]'), schema)).toEqual({ name: "auditor", description: "", permissions: [] });
    expect(error(() => deserializeJson(enc('["a"]'), serde(schema, { name: "NewRole" }))).kind).toBe("data");
    expect(error(() => deserializeJson(enc('["a","",[],1]'), schema)).kind).toBe("syntax");
  });

  test("custom hooks get the Value and fail with the enclosing position", () => {
    const op = serde(z.unknown(), {
      custom: (v) => {
        if ((v as { op?: string }).op === "ok") return v;
        throw SerdeError.custom("bad op");
      },
    });
    expect(error(() => deserializeJson(enc('{"ops":[{"op":"x"}]}'), z.object({ ops: z.array(op) }))).message).toBe("ops[0]: bad op");
  });

  test("deserializeJsonText reads without paths, as serde_json::from_str", () => {
    const e = error(() => deserializeJsonText('{"a":"x"}', z.object({ a: u32() })));
    expect([e.kind, e.path, e.message.startsWith("a: ")]).toEqual(["data", "a", false]);
  });
});

describe("query strings and forms", () => {
  const schema = z.object({ first: u32().nullish(), max: usize().nullish(), all: serde(bool(), { default: true }) });

  test("Rust FromStr rules and paths", () => {
    const cases: [string, string, string][] = [
      ["first=", "first", 'first: "" is not a whole number from 0 to 4294967295'],
      ["first=1.0", "first", 'first: "1.0" is not a whole number from 0 to 4294967295'],
      ["first=-1", "first", 'first: "-1" is not a whole number from 0 to 4294967295'],
      ["first=4294967296", "first", 'first: "4294967296" is not a whole number from 0 to 4294967295'],
      ["max=1&max=2", "", "`max` is given more than once"],
      ["first=+7", "first", 'first: " 7" is not a whole number from 0 to 4294967295'],
      ["all=yes", "all", 'all: "yes" is not true or false'],
    ];
    for (const [query, path, text] of cases) {
      const e = error(() => deserializeQuery(query, schema));
      expect([query, e.kind, e.path, e.message]).toEqual([query, "data", path, text]);
    }
    expect(deserializeQuery("first=%2B7&all=true&x=1", schema)).toEqual({ first: 7, all: true });
  });

  test("queryFromUri and forms", () => {
    expect(queryFromUri("/a/b?first=3#x", schema)).toEqual({ first: 3, all: false });
    expect(queryFromUri("/a/b", schema)).toEqual({ all: false });
    expect(deserializeForm(enc("first=%31&all=false"), schema)).toEqual({ first: 1, all: false });
  });
});

describe("chrono and cursors", () => {
  test("parseDateTime is chrono's value; parseDateTimeDb as sqlx binds it", () => {
    expect(parseDateTime("2026-01-02T03:04:05.1234567+02:00")).toBe("2026-01-02T01:04:05.123456700Z");
    expect(parseDateTimeDb("2026-01-02T03:04:05.1234567+02:00")).toBe("2026-01-02T01:04:05.123456Z");
    expect(parseDateTime("2026-01-02 03:04:05 UTC")).toBe("2026-01-02T03:04:05Z");
    expect(parseDateTimeDb("1999-12-31T23:59:59.9999985Z")).toBe("1999-12-31T23:59:59.999999Z");
    expect(parseDateTimeDb("1999-12-31T23:59:59.9999995Z")).toBe("2000-01-01T00:00:00Z");
    expect(parseDateTime("2016-12-31T23:59:60.5+01:00")).toBe("2016-12-31T22:59:60.500Z");
    expect(parseDateTimeDb("2016-12-31T23:59:60.5+01:00")).toBe("2016-12-31T23:00:00.500Z");
    expect(parseDateTime("1960-01-01T00:00:00.0000001Z")).toBe("1960-01-01T00:00:00.000000100Z");
    expect(parseDateTimeDb("1960-01-01T00:00:00.0000001Z")).toBe("1960-01-01T00:00:00.000001Z");
    expect(parseDateTime("2026-12-19T10:00:00.1234567891234Z")).toBe("2026-12-19T10:00:00.123456789Z");
    // Refused as chrono refuses them; the texts are the library's (release notes).
    expect(error(() => parseDateTime("2026-01-02"))).toBeInstanceOf(SerdeError);
    expect(error(() => parseDateTime("x"))).toBeInstanceOf(SerdeError);
    expect(error(() => parseDateTime("2026-02-30T00:00:00Z"))).toBeInstanceOf(SerdeError);
    expect(error(() => parseDateTime("2026-01-02T03:04:05Zx"))).toBeInstanceOf(SerdeError);
  });

  test("cursor keys are read as serde reads the key type", () => {
    const key = z.tuple([datetime(), uuid()]);
    const id = "0190f5a0-7c6e-7a3b-8c1d-2e3f4a5b6c7d";
    expect(decodeCursor(encodeCursor(["2026-01-02T03:04:05Z", id]), key)).toEqual(["2026-01-02T03:04:05Z", id]);
    expect(() => decodeCursor(encodeCursor(["2026-01-02T03:04:05Z"]), key)).toThrow("invalid cursor: ");
    expect(() => decodeCursor(encodeCursor([5, id]), z.tuple([i64(), uuid()]))).not.toThrow();
    expect(() => decodeCursor(encodeCursor(["x", id]), key)).toThrow("invalid cursor: ");
  });

  test("jsonPosition counts lines and bytes as serde_json", () => {
    expect(jsonPosition("ab\ncé", 6)).toEqual({ line: 2, column: 3 });
    expect(jsonPosition(enc("x"), 0)).toEqual({ line: 1, column: 0 });
  });
});

describe("zod transforms", () => {
  test("run on present values only, inside the visitor", () => {
    const at = datetime()
      .transform((t) => {
        if (t.startsWith("1")) throw SerdeError.custom("too old");
        return t;
      })
      .nullish();
    const schema = z.object({ starts_at: at });
    expect(deserializeJson(enc('{"starts_at":null}'), schema)).toEqual({});
    expect(deserializeJson(enc('{"starts_at":"2026-01-02T03:04:05Z"}'), schema)).toEqual({ starts_at: "2026-01-02T03:04:05Z" });
    expect(error(() => deserializeJson(enc('{"starts_at":"1999-01-02T03:04:05Z"}'), schema)).message).toBe("starts_at: too old");
  });

  test("an unknown variant names the variants", () => {
    const schema = z.object({ role: z.enum(["view", "comment", "edit", "admin"]) });
    const e = error(() => deserializeJson(enc('{"role":"x"}'), schema));
    expect([e.kind, e.path, e.message]).toEqual(["data", "role", "role: `x` is not a known variant; known variants: `view`, `comment`, `edit`, `admin`"]);
    expect(error(() => deserializeJson(enc("{"), schema)).kind).toBe("eof");
  });
});
