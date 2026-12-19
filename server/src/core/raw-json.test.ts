import { describe, expect, test } from "bun:test";

import { jsonParam } from "./audit.ts";
import { F64, jsonResponse, jsonText, RawJson, rawJson } from "./json.ts";
import { TempDb } from "./testing.ts";

describe("raw JSON", () => {
  test("jsonText writes a RawJson's text verbatim at any depth, as serde_json's RawValue", () => {
    const page = rawJson('{"b":1.0,"a":[1e+17,"x"]}');
    expect(page).toBeInstanceOf(RawJson);
    expect(jsonText(page)).toBe('{"b":1.0,"a":[1e+17,"x"]}');
    expect(jsonText({ id: 7, page, list: [page, new F64(2)] })).toBe(
      '{"id":7,"page":{"b":1.0,"a":[1e+17,"x"]},"list":[{"b":1.0,"a":[1e+17,"x"]},2.0]}',
    );
  });

  test("json answers embed it unchanged", async () => {
    const response = jsonResponse({ page: rawJson("[1.0,2]") });
    expect(await response.text()).toBe('{"page":[1.0,2]}');
  });

  test("a json/jsonb parameter sends it unchanged", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const db = await temp.connect();
    try {
      const [row] = await db.sql.unsafe("SELECT $1::text AS t, $2::jsonb::text AS b", [
        jsonParam(db.sql, rawJson('{"z":1.0,"a":2}')) as never,
        jsonParam(db.sql, { page: rawJson("[1.5]") }) as never,
      ]);
      // jsonb keeps the number's text (1.0 stays 1.0) and reorders keys: the text went out as given.
      expect(row?.["t"]).toBe('{"a": 2, "z": 1.0}');
      expect(row?.["b"]).toBe('{"page": [1.5]}');
    } finally {
      await db.close();
      await temp.drop();
    }
  });
});
