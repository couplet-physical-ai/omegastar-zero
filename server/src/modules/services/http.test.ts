import { describe, expect, test } from "bun:test";

import { z } from "zod";

import { bool, serde } from "../../core/index.ts";
import { INSTALL_BODY, installBodyOf, operationIds, parseSlice } from "./http.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

/** Checks that `parseSlice` refused the body: the error is the parser's own (non-empty) text. */
function expectRefused(result: { ok: boolean; error?: unknown }, label?: string) {
  expect(result.ok, label).toBe(false);
  expect(typeof result.error, label).toBe("string");
  expect(String(result.error).length, label).toBeGreaterThan(0);
}

/** An `InstallBody` read as http.ts reads it. */
function read(text: string) {
  const parsed = parseSlice(bytes(text), INSTALL_BODY);
  return parsed.ok ? { ok: true, value: installBodyOf(parsed.value) } : parsed;
}

describe("http", () => {
  test("operation_ids_come_from_every_path_and_method", () => {
    const doc = {
      paths: {
        "/api/v1/hello/b": { post: { operationId: "hello.b_create" }, parameters: [] },
        "/api/v1/hello/a": { get: { operationId: "hello.a_list" }, delete: { summary: "no id" } },
      },
    };
    expect(operationIds(doc)).toEqual(["hello.a_list", "hello.b_create"]);
    expect(operationIds(undefined)).toEqual([]);
  });

  test("bodies read as serde_json reads them", () => {
    expect(read("{}")).toEqual({ ok: true, value: { manifest: null, source: null } });
    expect(read('{"source": "procure", "other": 1}')).toEqual({
      ok: true,
      value: { manifest: null, source: "procure" },
    });
    expect(read("[]")).toEqual({ ok: true, value: { manifest: null, source: null } });
    expectRefused(read('{"source": 3}'));
  });

  test("plain structs read as serde_json::from_slice reads them", () => {
    const enabled = serde(z.object({ enabled: bool() }), { name: "SetState" });
    // serde_derive also takes a struct as a sequence, ignores unknown fields and refuses a repeated one.
    expect(parseSlice(bytes("[true]"), enabled)).toEqual({ ok: true, value: { enabled: true } });
    expect(parseSlice(bytes('{"enabled": false, "x": 1}'), enabled)).toEqual({ ok: true, value: { enabled: false } });
    // Refused: a repeated field, a wrong type, a missing field, an empty body, trailing bytes, a leading BOM.
    for (const text of [
      '{"enabled": true, "enabled": false}',
      '{"enabled": 1}',
      "{}",
      " ",
      '{"enabled": true}x',
      "\uFEFF{}",
    ]) {
      expectRefused(parseSlice(bytes(text), enabled), text);
    }
  });

  test("operation_ids_sort_by_bytes", () => {
    const doc = { paths: { "/b": { get: { operationId: "x.\u{1F600}" } }, "/a": { get: { operationId: "x.\uFF61" } } } };
    // `Vec<String>::sort` compares UTF-8 bytes: U+FF61 (EF BD A1) before U+1F600 (F0 …), which UTF-16 order
    // (D83D … before FF61) would swap.
    expect(operationIds(doc)).toEqual(["x.\uFF61", "x.\u{1F600}"]);
  });
});
