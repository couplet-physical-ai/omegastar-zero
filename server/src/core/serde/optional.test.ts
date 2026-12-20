// `.optional()` on a request field is serde's `Option<T>`.
// v0.2.5 read a missing field and `null` as `None`.
// So both reach the handler as an absent key, never `null`, on every builder kind and every entry point.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { z } from "zod";

import { formBody, jsonBody, type OmzEnv, onError, queryParams } from "../hono.ts";
import { jsonText } from "../json.ts";
import {
  bool,
  char,
  datetime,
  datetimeDb,
  deserializeForm,
  deserializeJson,
  deserializeQuery,
  deserializeValue,
  f32,
  f64Num,
  i8,
  i16,
  i32,
  i64,
  i64Exact,
  ipAddr,
  isize,
  isizeExact,
  naiveDate,
  pathBuf,
  string,
  u8,
  u16,
  u32,
  u64,
  u64Exact,
  usize,
  usizeExact,
  uuid,
  value,
} from "./index.ts";

/// Every builder kind, with a present value as JSON and as a query value, and what it reads as.
const KINDS: [string, () => z.ZodType, unknown, string | undefined, unknown][] = [
  ["string()", string, "x", "x", "x"],
  ["z.string()", () => z.string(), "x", "x", "x"],
  ["bool()", bool, true, "true", true],
  ["u8()", u8, 7, "7", 7],
  ["u16()", u16, 7, "7", 7],
  ["u32()", u32, 7, "7", 7],
  ["u64()", u64, 7, "7", 7],
  ["usize()", usize, 7, "7", 7],
  ["i8()", i8, -7, "-7", -7],
  ["i16()", i16, -7, "-7", -7],
  ["i32()", i32, -7, "-7", -7],
  ["i64()", i64, -7, "-7", -7],
  ["isize()", isize, -7, "-7", -7],
  ["i64Exact()", i64Exact, 7, "7", 7n],
  ["u64Exact()", u64Exact, 7, "7", 7n],
  ["usizeExact()", usizeExact, 7, "7", 7n],
  ["isizeExact()", isizeExact, 7, "7", 7n],
  ["f32()", f32, 1.5, "1.5", 1.5],
  ["f64Num()", f64Num, 1.5, "1.5", 1.5],
  ["char()", char, "c", "c", "c"],
  ["pathBuf()", pathBuf, "/a", "/a", "/a"],
  ["uuid()", uuid, "0190F5A0-7C6E-7A3B-8C1D-2E3F4A5B6C7D", "0190F5A0-7C6E-7A3B-8C1D-2E3F4A5B6C7D", "0190f5a0-7c6e-7a3b-8c1d-2e3f4a5b6c7d"],
  ["datetime()", datetime, "2026-01-02T03:04:05+01:00", "2026-01-02T03:04:05%2B01:00", "2026-01-02T02:04:05Z"],
  ["datetimeDb()", datetimeDb, "2026-01-02T03:04:05.1234567Z", "2026-01-02T03:04:05.1234567Z", "2026-01-02T03:04:05.123456Z"],
  ["naiveDate()", naiveDate, "2026-01-02", "2026-01-02", "2026-01-02"],
  ["ipAddr()", ipAddr, "::FFFF:1.2.3.4", "::FFFF:1.2.3.4", "::ffff:1.2.3.4"],
  ["z.enum", () => z.enum(["a", "b"]), "b", "b", "b"],
  ["struct", () => z.object({ n: u32() }), { n: 1 }, undefined, { n: 1 }],
  ["vec", () => z.array(u32()), [1, 2], undefined, [1, 2]],
  ["map", () => z.record(z.string(), u32()), { b: 2, a: 1 }, undefined, { a: 1, b: 2 }],
  ["value()", value, { z: [1] }, undefined, { z: [1] }],
  ["z.unknown()", () => z.unknown(), "s", undefined, "s"],
];

const enc = (text: string) => new TextEncoder().encode(text);

const answer = (out: unknown) => new Response(jsonText({ keys: Object.keys(out as object), out }));

function app(schema: z.ZodType): Hono<OmzEnv> {
  const hono = new Hono<OmzEnv>();
  hono.onError(onError);
  hono.post("/json", async (c) => answer(await jsonBody(c, schema)));
  hono.get("/query", (c) => answer(queryParams(c, schema)));
  hono.post("/form", async (c) => answer(await formBody(c, schema)));
  return hono;
}

describe(".optional() is Option<T>: missing and null are None", () => {
  for (const [name, make, present, query, read] of KINDS) {
    test(name, async () => {
      const schema = z.object({ v: make().optional(), k: u8() });
      for (const body of ['{"v":null,"k":1}', '{"k":1}']) {
        const out = deserializeJson(enc(body), schema);
        expect(out).toEqual({ k: 1 });
        expect(Object.keys(out)).toEqual(["k"]);
        const fromValue = deserializeValue(JSON.parse(body), schema);
        expect(Object.keys(fromValue)).toEqual(["k"]);
      }
      expect(deserializeJson(enc(jsonText({ v: present, k: 1 })), schema)).toEqual({ v: read, k: 1 });
      expect(deserializeValue({ v: present, k: 1 }, schema)).toEqual({ v: read, k: 1 });
      expect(Object.keys(deserializeQuery("k=1", schema))).toEqual(["k"]);
      expect(Object.keys(deserializeForm(enc("k=1"), schema))).toEqual(["k"]);
      if (query !== undefined) {
        expect(deserializeQuery(`v=${query}&k=1`, schema)).toEqual({ v: read, k: 1 });
        expect(deserializeForm(enc(`v=${query}&k=1`), schema)).toEqual({ v: read, k: 1 });
      }

      const hono = app(schema);
      for (const body of ['{"v":null,"k":1}', '{"k":1}']) {
        const res = await hono.request("/json", { method: "POST", body, headers: { "content-type": "application/json" } });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe('{"keys":["k"],"out":{"k":1}}');
      }
      const q = await hono.request("/query?k=1");
      expect([q.status, await q.text()]).toEqual([200, '{"keys":["k"],"out":{"k":1}}']);
      const f = await hono.request("/form", { method: "POST", body: "k=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
      expect([f.status, await f.text()]).toEqual([200, '{"keys":["k"],"out":{"k":1}}']);
    });
  }

  test("nested, in arrays and in a struct's sequence form", () => {
    const Inner = z.object({ a: uuid().optional(), b: z.array(u8().optional()) });
    const schema = z.object({ inner: Inner.optional(), list: z.array(Inner) });
    const out = deserializeJson(enc('{"inner":{"a":null,"b":[null,1]},"list":[{"b":[]},[null,[2]]]}'), schema);
    expect(out).toEqual({ inner: { b: [undefined, 1] }, list: [{ b: [] }, { b: [2] }] });
    expect(Object.keys(out.inner ?? {})).toEqual(["b"]);
  });

  test("a stage after .optional() is a deserialize_with hook: it gets null; .nullable().optional() alike", () => {
    const seen: unknown[] = [];
    const hooked = z.object({ v: u8().optional().transform((v) => (seen.push(v), v ?? 0)) });
    expect(deserializeJson(enc('{"v":null}'), hooked)).toEqual({ v: 0 });
    expect(seen).toEqual([null]);
    expect(deserializeJson(enc('{"v":null}'), z.object({ v: u8().nullable().optional() }))).toEqual({});
  });
});
