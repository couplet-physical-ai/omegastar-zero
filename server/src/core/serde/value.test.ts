// serde_json::from_value / from_str through the zod schemas: what is accepted and the values (see the `value`
// rows of testdata/oracle-2.json for the oracle-checked set). Texts are zod's except the glue's own.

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
    expect(failure(() => deserializeValue({ v: f64(6) }, One))).toBeString();
    expect(failure(() => deserializeValue(parseJson('{"v":6.0}'), One))).toBeString();
    expect(failure(() => deserializeValue({ v: 256 }, One))).toBeString();
    expect(failure(() => deserializeValue({ v: JSON.rawJSON("18446744073709551615") }, One))).toBeString();
    expect(deserializeValue({ v: JSON.rawJSON("255") }, One)).toEqual({ v: 255 });
  });

  test("structs read from arrays", () => {
    expect(deserializeValue([6], One)).toEqual({ v: 6 });
    expect(failure(() => deserializeValue([], One))).toBeString();
    expect(failure(() => deserializeValue([6, 7], One))).toBeString();
  });

  test("maps are visited in key order; missing and unknown as serde", () => {
    const Two = serde(z.object({ a: u32(), b: u32() }), { name: "Two" });
    expect(failure(() => deserializeValue({ b: "x", a: "y" }, Two))).toBeString();
    expect(failure(() => deserializeValue({ a: 1 }, Two))).toBe("`b` is required");
    const Strict = serde(z.strictObject({ a: u32() }), { name: "Strict" });
    expect(failure(() => deserializeValue({ a: 1, z: 2, b: 3 }, Strict))).toBeString();
    expect(fromValue(One, { v: 1, extra: [1] })).toEqual({ v: 1 });
  });

  test("enums, uuids and options", () => {
    const Role = serde(z.object({ role: z.enum(["view", "comment", "edit", "admin"]) }), { name: "R" });
    expect(failure(() => deserializeValue({ role: "x" }, Role))).toStartWith("`x` is not a known variant");
    let kind: string | undefined;
    try {
      deserializeValue({ role: 1 }, Role);
    } catch (e) {
      kind = (e as SerdeError).kind;
    }
    expect(kind).toBe("data");
    expect(deserializeValue({ id: "0190F5A07C6E7A3B8C1D2E3F4A5B6C7D" }, z.object({ id: uuid() }))).toEqual({
      id: "0190f5a0-7c6e-7a3b-8c1d-2e3f4a5b6c7d",
    });
    expect(deserializeValue({ a: null }, z.object({ a: u8().nullish() }))).toEqual({});
  });
});

describe("fromStr", () => {
  test("plain serde_json: no path; syntax errors with line and column", () => {
    expect(fromStr(One, '{"v":1}')).toEqual({ v: 1 });
    expect(failure(() => fromStr(One, '{"v":300}'))).not.toStartWith("v:");
    expect(failure(() => fromStr(One, "{"))).toEndWith(" at line 1 column 1");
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
      expect((thrown as Error).cause).toBeInstanceOf(SerdeError);
      expect(await settings.get(db.sql, "t.ok", (v) => v)).toEqual({ v: 6 });
    } finally {
      await state.dbIfAttached()?.close(0);
      await temp.drop();
    }
  });
});
