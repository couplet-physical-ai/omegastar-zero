// serde_json::from_value / from_str through the zod schemas; the texts are serde_json 1.0.157's (see the
// `value` rows of testdata/oracle-2.json for the oracle-checked set).

import { describe, expect, test } from "bun:test";
import { z } from "zod";

import { f64, parseJson } from "../json.ts";
import { Db } from "../db.ts";
import * as settings from "../settings.ts";
import { spec, TempDb, testState } from "../testing.ts";
import { deserializeValue, fromStr, fromValue, SerdeError, serde, u8, u32, uuid } from "./index.ts";

function failure(run: () => unknown): string {
  try {
    run();
  } catch (e) {
    if (e instanceof SerdeError) return e.message;
    throw e;
  }
  throw new Error("no error");
}

const One = serde(z.object({ v: u8() }), { name: "One" });

describe("deserializeValue", () => {
  test("numbers keep their kind", () => {
    expect(deserializeValue({ v: 6 }, One)).toEqual({ v: 6 });
    expect(failure(() => deserializeValue({ v: f64(6) }, One))).toBe("invalid type: floating point `6.0`, expected u8");
    expect(failure(() => deserializeValue(parseJson('{"v":6.0}'), One))).toBe("invalid type: floating point `6.0`, expected u8");
    expect(failure(() => deserializeValue({ v: 256 }, One))).toBe("invalid value: integer `256`, expected u8");
    expect(failure(() => deserializeValue({ v: JSON.rawJSON("18446744073709551615") }, One))).toBe(
      "invalid value: integer `18446744073709551615`, expected u8",
    );
  });

  test("structs read from arrays, with serde's lengths", () => {
    expect(deserializeValue([6], One)).toEqual({ v: 6 });
    expect(failure(() => deserializeValue([], One))).toBe("invalid length 0, expected struct One with 1 element");
    expect(failure(() => deserializeValue([6, 7], One))).toBe("invalid length 2, expected fewer elements in array");
  });

  test("maps are visited in key order; missing and unknown as serde", () => {
    const Two = serde(z.object({ a: u32(), b: u32() }), { name: "Two" });
    expect(failure(() => deserializeValue({ b: "x", a: "y" }, Two))).toBe('invalid type: string "y", expected u32');
    expect(failure(() => deserializeValue({ a: 1 }, Two))).toBe("missing field `b`");
    const Strict = serde(z.strictObject({ a: u32() }), { name: "Strict" });
    expect(failure(() => deserializeValue({ a: 1, z: 2, b: 3 }, Strict))).toBe("unknown field `b`, expected `a`");
    expect(fromValue(One, { v: 1, extra: [1] })).toEqual({ v: 1 });
  });

  test("enums, uuids and options", () => {
    const Role = serde(z.object({ role: z.enum(["view", "comment", "edit", "admin"]) }), { name: "R" });
    expect(failure(() => deserializeValue({ role: "x" }, Role))).toBe(
      "unknown variant `x`, expected one of `view`, `comment`, `edit`, `admin`",
    );
    expect(failure(() => deserializeValue({ role: 1 }, Role))).toBe("invalid type: integer `1`, expected string or map");
    expect(deserializeValue({ id: "0190F5A07C6E7A3B8C1D2E3F4A5B6C7D" }, z.object({ id: uuid() }))).toEqual({
      id: "0190f5a0-7c6e-7a3b-8c1d-2e3f4a5b6c7d",
    });
    expect(deserializeValue({ a: null }, z.object({ a: u8().nullish() }))).toEqual({});
  });
});

describe("fromStr", () => {
  test("plain serde_json: line and column, no path", () => {
    expect(fromStr(One, '{"v":1}')).toEqual({ v: 1 });
    expect(failure(() => fromStr(One, '{"v":300}'))).toBe("invalid value: integer `300`, expected u8 at line 1 column 8");
    expect(failure(() => fromStr(One, "{"))).toBe("EOF while parsing an object at line 1 column 1");
  });
});

describe("settings.get with a schema", () => {
  test("is serde_json::from_value", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const state = testState([spec("people", true)]);
    try {
      await state.attachDb(await Db.connect(temp.url));
      const db = state.db();
      await settings.set(db.sql, "t.hours", { v: f64(6) });
      await settings.set(db.sql, "t.ok", { v: 6 });
      expect(await settings.get(db.sql, "t.ok", One)).toEqual({ v: 6 });
      expect(await settings.get(db.sql, "t.missing", One)).toBeUndefined();
      let thrown: unknown;
      try {
        await settings.get(db.sql, "t.hours", One);
      } catch (e) {
        thrown = e;
      }
      expect((thrown as Error & { kind?: string }).kind).toBe("json");
      expect(((thrown as Error).cause as Error).message).toBe("invalid type: floating point `6.0`, expected u8");
      expect(await settings.get(db.sql, "t.ok", (v) => v)).toEqual({ v: 6 });
    } finally {
      await state.dbIfAttached()?.close(0);
      await temp.drop();
    }
  });
});
