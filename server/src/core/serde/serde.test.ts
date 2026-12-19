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

  test("errors carry kind, path, line and column", () => {
    const e = error(() => deserializeJson(enc('{"a":\n {"b": "x"}}'), z.object({ a: z.object({ b: u32() }) })));
    expect(e.message).toBe('a.b: invalid type: string "x", expected u32 at line 2 column 10');
    expect([e.kind, e.path, e.line, e.column]).toEqual(["data", "a.b", 2, 10]);
    const s = error(() => deserializeJson(enc("{"), z.object({})));
    expect([s.kind, s.message]).toEqual(["eof", "EOF while parsing an object at line 1 column 1"]);
    const t = error(() => deserializeJson(enc("{} x"), z.object({})));
    expect([t.kind, t.message]).toEqual(["syntax", "trailing characters at line 1 column 4"]);
  });

  test("missing fields come after the input's own errors, in field order", () => {
    const schema = z.object({ a: z.string(), b: z.string(), c: u8() });
    expect(error(() => deserializeJson(enc('{"c":300}'), schema)).message).toBe(
      "c: invalid value: integer `300`, expected u8 at line 1 column 8",
    );
    expect(error(() => deserializeJson(enc('{"c":3}'), schema)).message).toBe("missing field `a` at line 1 column 7");
    expect(error(() => deserializeJson(enc('{"message":null}'), z.object({ message: z.string() }))).message).toBe(
      "message: invalid type: null, expected a string at line 1 column 15",
    );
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
    expect(error(() => deserializeJson(enc('{"b":null}'), schema)).message).toBe(
      "b: invalid type: null, expected a string at line 1 column 9",
    );
  });

  test("transforms run on the result", () => {
    const schema = z.object({ n: u32().transform((n) => n * 2) });
    expect(deserializeJson(enc('{"n":4}'), schema)).toEqual({ n: 8 });
  });

  test("deny_unknown_fields names the fields", () => {
    const schema = serde(z.strictObject({ id: uuid(), kind: z.enum(["page", "inline"]) }), { name: "New" });
    expect(error(() => deserializeJson(enc('{"x":1}'), schema)).message).toBe(
      "x: unknown field `x`, expected `id` or `kind` at line 1 column 4",
    );
    expect(error(() => deserializeJson(enc('{"kind":"thread"}'), schema)).message).toBe(
      "kind: unknown variant `thread`, expected `page` or `inline` at line 1 column 16",
    );
  });

  test("a struct may come as an array", () => {
    const schema = z.object({ name: z.string(), description: serde(z.string(), { default: true }), permissions: z.array(z.string()) });
    expect(deserializeJson(enc('["auditor","",[]]'), schema)).toEqual({ name: "auditor", description: "", permissions: [] });
    expect(error(() => deserializeJson(enc('["a"]'), serde(schema, { name: "NewRole" }))).message).toBe(
      "invalid length 2, expected struct NewRole with 3 elements at line 1 column 5",
    );
  });

  test("custom hooks get the Value and fail with the enclosing position", () => {
    const op = serde(z.unknown(), {
      custom: (v) => {
        if ((v as { op?: string }).op === "ok") return v;
        throw SerdeError.custom("bad op");
      },
    });
    expect(error(() => deserializeJson(enc('{"ops":[{"op":"x"}]}'), z.object({ ops: z.array(op) }))).message).toBe(
      "ops[0]: bad op at line 1 column 19",
    );
  });

  test("deserializeJsonText reads without paths, as serde_json::from_str", () => {
    expect(error(() => deserializeJsonText('{"a":"x"}', z.object({ a: u32() }))).message).toBe(
      'invalid type: string "x", expected u32 at line 1 column 8',
    );
  });
});

describe("query strings and forms", () => {
  const schema = z.object({ first: u32().nullish(), max: usize().nullish(), all: serde(bool(), { default: true }) });

  test("Rust FromStr texts and paths", () => {
    const cases: [string, string][] = [
      ["first=", "first: cannot parse integer from empty string"],
      ["first=1.0", "first: invalid digit found in string"],
      ["first=-1", "first: invalid digit found in string"],
      ["first=4294967296", "first: number too large to fit in target type"],
      ["max=1&max=2", "duplicate field `max`"],
      ["first=+7", "first: invalid digit found in string"],
      ["all=yes", "all: provided string was not `true` or `false`"],
    ];
    for (const [query, text] of cases) expect(error(() => deserializeQuery(query, schema)).message).toBe(text);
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
    expect(error(() => parseDateTime("2026-01-02")).message).toBe("premature end of input");
    expect(error(() => parseDateTime("x")).message).toBe("input contains invalid characters");
    expect(error(() => parseDateTime("2026-02-30T00:00:00Z")).message).toBe("input is out of range");
    expect(error(() => parseDateTime("2026-01-02T03:04:05Zx")).message).toBe("trailing input");
  });

  test("cursor keys are read as serde reads the key type", () => {
    const key = z.tuple([datetime(), uuid()]);
    const id = "0190f5a0-7c6e-7a3b-8c1d-2e3f4a5b6c7d";
    expect(decodeCursor(encodeCursor(["2026-01-02T03:04:05Z", id]), key)).toEqual(["2026-01-02T03:04:05Z", id]);
    expect(() => decodeCursor(encodeCursor(["2026-01-02T03:04:05Z"]), key)).toThrow(
      "invalid cursor: invalid length 1, expected a tuple of size 2 at line 1 column 24",
    );
    expect(() => decodeCursor(encodeCursor([5, id]), z.tuple([i64(), uuid()]))).not.toThrow();
    expect(() => decodeCursor(encodeCursor(["x", id]), key)).toThrow(
      "invalid cursor: input contains invalid characters at line 1 column 4",
    );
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
    expect(error(() => deserializeJson(enc('{"starts_at":"1999-01-02T03:04:05Z"}'), schema)).message).toBe(
      "starts_at: too old at line 1 column 35",
    );
  });

  test("an enum of four names says one of", () => {
    const schema = z.object({ role: z.enum(["view", "comment", "edit", "admin"]) });
    expect(error(() => deserializeJson(enc('{"role":"x"}'), schema)).message).toBe(
      "role: unknown variant `x`, expected one of `view`, `comment`, `edit`, `admin` at line 1 column 11",
    );
    expect(error(() => deserializeJson(enc("{"), schema)).message).toBe("EOF while parsing an object at line 1 column 1");
  });
});
