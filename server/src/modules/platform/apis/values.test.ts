import { describe, expect, test } from "bun:test";

import { F64, f64, jsonText, nowNanos, parseJson, timestampNanos } from "../../../core/index.ts";
import { errorBody, errorStatus } from "../error.ts";
import type { ApiSpec, Class, FieldKind } from "./spec.ts";
import { parseApiSpec, parseFieldKind } from "./spec.ts";
import type { Ctx, Outcome } from "./values.ts";
import {
  badAt,
  badError,
  check,
  checkClass,
  dateString,
  isNaiveDate,
  orThrow,
  parseText,
  parseUuid,
  record,
} from "./values.ts";

function kind(value: unknown): FieldKind {
  return parseFieldKind(value);
}

function checked(k: unknown, v: unknown): Outcome<unknown> | { ok: false; reason: string } {
  const out = check("f", kind(k), v);
  return out.ok ? out : { ok: false, reason: out.error.reason };
}

/** A value as core's `parseJson` reads it (what `Db` hands over for jsonb). */
function jsonValue(text: string): unknown {
  return parseJson(text);
}

function spec(): ApiSpec {
  return parseApiSpec({
    title: "T",
    fields: {
      name: { type: "string", required: true },
      qty: { type: "integer", default: 1 },
      owner: { type: "person", default: "$actor" },
      day: { type: "date", default: "$today" },
      at: { type: "datetime", default: "$now" },
      code: { type: "string", sequence: { format: "C-{n}" } },
      note: { type: "text" },
    },
  });
}

function ctx(actor: string | null): Ctx {
  return { actor, now: timestampNanos("2026-03-04T05:06:07Z") };
}

/** A `time` value as values stores it: chrono's UTC text, or `undefined` where chrono refused it. */
function norm(text: string): string | undefined {
  const t = checkClass("t", "time", text);
  return t.ok ? (t.value as string) : undefined;
}

describe("values", () => {
  test("values_are_checked_and_normalized_by_kind", () => {
    const id = Bun.randomUUIDv7();
    const upper = id.toUpperCase();
    const cases: [unknown, unknown, unknown][] = [
      [{ type: "string", max: 3 }, "abc", "abc"],
      [{ type: "text" }, "long", "long"],
      [{ type: "integer", min: 1, max: 3 }, 3, 3],
      [{ type: "integer", min: 1 }, 1, 1],
      [{ type: "number", min: 0.5, max: 1.5 }, 1.5, 1.5],
      [{ type: "number", min: 0.5 }, 0.5, 0.5],
      [{ type: "boolean" }, false, false],
      [{ type: "date" }, "2026-02-28", "2026-02-28"],
      [{ type: "datetime" }, "2026-01-01T02:00:00+02:00", "2026-01-01T00:00:00Z"],
      [{ type: "enum", values: ["a", "b"] }, "b", "b"],
      [{ type: "ref", to: "x" }, upper, id],
      [{ type: "person" }, id, id],
      [{ type: "json" }, { any: [1] }, { any: [1] }],
      [{ type: "array", items: { type: "integer" } }, [1, 2], [1, 2]],
    ];
    for (const [k, v, want] of cases) expect(checked(k, v)).toEqual({ ok: true, value: want });
  });

  test("misfits_name_the_reason", () => {
    const cases: [unknown, unknown, string][] = [
      [{ type: "string", max: 2 }, "abc", "must be at most 2 characters"],
      [{ type: "string" }, 1, "must be a string"],
      [{ type: "integer", min: 1 }, 0, "must be at least 1"],
      [{ type: "integer", max: 1 }, 2, "must be at most 1"],
      [{ type: "integer" }, 1.5, "must be an integer"],
      [{ type: "number", max: 1.5 }, 1.6, "must be at most 1.5"],
      [{ type: "number" }, "1", "must be a number"],
      [{ type: "boolean" }, "true", "must be true or false"],
      [{ type: "date" }, "2026-02-30", "must be a date (YYYY-MM-DD)"],
      [{ type: "datetime" }, "yesterday", "must be an RFC 3339 datetime"],
      [{ type: "enum", values: ["a", "b"] }, "c", "must be one of a, b"],
      [{ type: "person" }, "nope", "must be a UUID"],
      [{ type: "array", items: { type: "integer" } }, 1, "must be an array"],
    ];
    for (const [k, v, reason] of cases) expect(checked(k, v)).toEqual({ ok: false, reason });
    const item = check("tags", kind({ type: "array", items: { type: "integer" } }), [1, "x"]);
    expect(item.ok ? "" : item.error.path).toBe("tags[1]");
  });

  test("query_text_parses_into_its_class", () => {
    const good: [Class, string, unknown][] = [
      ["int", "42", 42],
      ["num", "2.5", 2.5],
      ["bool", "true", true],
      ["text", "hi", "hi"],
      ["date", "2026-01-02", "2026-01-02"],
      ["json", '{"a":1}', { a: 1 }],
    ];
    for (const [c, text, want] of good) expect(parseText("q", c, text)).toEqual({ ok: true, value: want });
    const bad: [Class, string][] = [
      ["int", "4.2"],
      ["num", "x"],
      ["bool", "yes"],
      ["uuid", "x"],
      ["json", "{"],
    ];
    for (const [c, text] of bad) expect(parseText("q", c, text).ok).toBe(false);
    expect(checkClass("c", "time", "2026-01-01T00:00:00.5+01:00")).toEqual({
      ok: true,
      value: "2025-12-31T23:00:00.500Z",
    });
  });

  test("creates_get_defaults_and_need_required_fields", () => {
    const me = Bun.randomUUIDv7();
    const made = record(spec(), { name: "x" }, "create", ctx(me));
    expect(made).toEqual({
      ok: true,
      value: { name: "x", qty: 1, owner: me, day: "2026-03-04", at: "2026-03-04T05:06:07Z" },
    });
    const nobody = orThrow(record(spec(), { name: "x", qty: 5 }, "create", ctx(null)));
    expect(nobody.owner).toBeNull();
    expect(nobody.qty).toBe(5);
    const cases: [Record<string, unknown>, string, string][] = [
      [{}, "name", "is required"],
      [{ name: null }, "name", "is required"],
      [{ name: "x", extra: 1 }, "extra", "is not a field of this API"],
      [{ name: "x", code: "C-9" }, "code", "is assigned by the server (sequence); leave it out"],
      [{ name: 5 }, "name", "must be a string"],
    ];
    for (const [input, path, reason] of cases) {
      const bad = record(spec(), input, "create", ctx(null));
      expect(bad.ok ? null : [bad.error.path, bad.error.reason]).toEqual([path, reason]);
    }
  });

  test("patches_touch_only_given_fields", () => {
    const patch = record(spec(), { note: null, qty: 3, code: "C-1" }, "patch", ctx(null));
    expect(patch).toEqual({ ok: true, value: { note: null, qty: 3, code: "C-1" } });
    const bad = record(spec(), { name: null }, "patch", ctx(null));
    expect(bad.ok ? "" : bad.error.reason).toBe("is required and cannot be cleared");
    const empty = orThrow(record(spec(), {}, "patch", ctx(null)));
    expect(Object.keys(empty)).toEqual([]);
  });
});

// Beyond the Rust tests: chrono's and the uuid crate's exact behaviour.
describe("parity details", () => {
  test("dates_parse_as_chrono_parse_from_str", () => {
    for (const ok of ["2026-01-02", "2026-1-2", " 2026- 1- 2", "+12026-01-02", "-0001-01-01", "0-01-01", "2024-02-29"]) {
      expect(isNaiveDate(ok)).toBe(true);
    }
    for (const bad of ["2026-01-02 ", "20261-01-01", "2025-02-29", "2026-13-01", "2026-01-00", "2026/01/02", "", "+262143-01-01"]) {
      expect(isNaiveDate(bad)).toBe(false);
    }
  });

  test("datetimes_parse_and_print_as_chrono", () => {
    expect(norm("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00Z");
    expect(norm("2026-01-01t00:00:00.123456z")).toBe("2026-01-01T00:00:00.123456Z");
    expect(norm("2026-01-01 00:00:00.1234567891-00:30")).toBe("2026-01-01T00:30:00.123456789Z");
    expect(norm("2026-01-01T00:00:00.000001\u221201:00")).toBe("2026-01-01T01:00:00.000001Z");
    expect(norm("2016-12-31T23:59:60+01:00")).toBe("2016-12-31T22:59:60Z");
    expect(norm("0000-01-01T00:00:00+01:00")).toBe("-0001-12-31T23:00:00Z");
    expect(norm("9999-12-31T23:00:00-05:00")).toBe("+10000-01-01T04:00:00Z");
    for (const bad of ["2026-01-01T00:00:00", "2026-01-01T00:00:00+0100", "2026-01-01T24:00:00Z", "2026-01-01T00:00:00.Z", "2026-01-01T00:00:00+24:00", "2026-01-01T00:00:00Zx", "2026-02-30T00:00:00Z"]) {
      expect(norm(bad)).toBeUndefined();
    }
    expect(dateString(timestampNanos("2026-03-04T23:59:59Z"))).toBe("2026-03-04");
    expect(dateString(timestampNanos("2026-03-04T23:59:59-01:00"))).toBe("2026-03-05");
    const now = orThrow(record(spec(), { name: "x" }, "create", { actor: null, now: nowNanos() }));
    expect(now.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3}|\.\d{6}|\.\d{9})?Z$/);
    // chrono's Utc::now() on Linux has nanoseconds: all nine digits survive the round trip.
    expect(norm("2026-12-19T19:55:52.430795751Z")).toBe("2026-12-19T19:55:52.430795751Z");
  });

  test("uuids_parse_as_the_uuid_crate", () => {
    const id = "936da01f-9abd-4d9d-80c7-02af85c822a8";
    for (const form of [id, id.toUpperCase(), id.replaceAll("-", ""), `{${id}}`, `URN:uuid:${id}`]) {
      expect(parseUuid(form)).toBe(id);
    }
    for (const bad of [`{${id}`, `${id} `, id.slice(1), "x", `{${id.replaceAll("-", "")}}`]) {
      expect(parseUuid(bad)).toBeUndefined();
    }
  });

  test("numbers_and_json_follow_serde_json", () => {
    expect(parseText("q", "int", "+7")).toEqual({ ok: true, value: 7 });
    expect(parseText("q", "int", "9223372036854775808").ok).toBe(false);
    // `"1.".parse::<f64>()` then `Number::from_f64`: a float, written `1.0`.
    const one = parseText("q", "num", "1.");
    expect(one).toEqual({ ok: true, value: f64(1) });
    expect(jsonText((one as { value: unknown }).value)).toBe("1.0");
    expect(parseText("q", "num", "1.5")).toEqual({ ok: true, value: 1.5 });
    // i64 beyond 2^53 stays exact.
    const big = parseText("q", "int", "9223372036854775807");
    expect(jsonText((big as { value: unknown }).value)).toBe("9223372036854775807");
    expect(parseText("q", "int", "-9223372036854775808").ok).toBe(true);
    for (const n of ["9007199254740993", "-9007199254740993"]) {
      expect(jsonText((parseText("q", "int", n) as { value: unknown }).value)).toBe(n);
    }
    expect(jsonText((parseText("q", "int", "+9007199254740993") as { value: unknown }).value)).toBe("9007199254740993");
    for (const bad of ["-9223372036854775809", "", "+", "-", "1.0", "1e3", " 1", "--1"]) {
      expect(parseText("q", "int", bad).ok).toBe(false);
    }
    expect(parseText("q", "num", "1e400").ok).toBe(false);
    expect(parseText("q", "num", "inf").ok).toBe(false);
    expect(parseText("q", "json", '"\\ud800"').ok).toBe(false);
    expect(parseText("q", "json", `${"[".repeat(127)}${"]".repeat(127)}`).ok).toBe(true);
    expect(parseText("q", "json", `${"[".repeat(128)}${"]".repeat(128)}`).ok).toBe(false);
    expect(Object.keys((parseText("q", "json", '{"b":1,"a":2}') as { value: object }).value)).toEqual(["a", "b"]);
    expect(checked({ type: "number", min: 1e21 }, 1)).toEqual({ ok: false, reason: "must be at least 1000000000000000000000" });
  });

  test("floats_and_big_integers_from_parse_json_are_serde_numbers", () => {
    // A float is never an integer, not even `1.0`.
    expect(checked({ type: "integer" }, jsonValue("1.0"))).toEqual({ ok: false, reason: "must be an integer" });
    expect(checked({ type: "integer" }, jsonValue("-0"))).toEqual({ ok: false, reason: "must be an integer" });
    // Integers beyond 2^53 are exact and compared exactly.
    const max = jsonValue("9223372036854775807");
    const ok = checked({ type: "integer" }, max) as { ok: true; value: unknown };
    expect(jsonText(ok.value)).toBe("9223372036854775807");
    expect(checked({ type: "integer" }, jsonValue("9223372036854775808"))).toEqual({ ok: false, reason: "must be an integer" });
    expect(checked(jsonValue('{"type":"integer","max":9007199254740992}'), jsonValue("9007199254740993"))).toEqual({
      ok: false,
      reason: "must be at most 9007199254740992",
    });
    expect(checked(jsonValue('{"type":"integer","min":-9223372036854775808}'), jsonValue("-9223372036854775807")).ok).toBe(true);
    // A number field takes floats and integers as they are.
    const float = checked({ type: "number" }, jsonValue("2.0")) as { ok: true; value: unknown };
    expect(float.value).toBeInstanceOf(F64);
    expect(jsonText(float.value)).toBe("2.0");
    expect(jsonText((checked({ type: "number" }, jsonValue("18446744073709551615")) as { value: unknown }).value)).toBe(
      "18446744073709551615",
    );
    expect(checked(jsonValue('{"type":"number","max":1.0}'), jsonValue("1.5"))).toEqual({ ok: false, reason: "must be at most 1" });
    expect(checked(jsonValue('{"type":"number","min":0.5}'), jsonValue("0.25"))).toEqual({ ok: false, reason: "must be at least 0.5" });
    // JSON values keep their numbers.
    const json = checkClass("f", "json", jsonValue('{"b":1.0,"a":[1e-7,12345678901234567890]}')) as { value: unknown };
    expect(jsonText(json.value)).toBe('{"a":[1e-7,12345678901234567890],"b":1.0}');
    expect(jsonText((parseText("q", "json", '{"x":1.0}') as { value: unknown }).value)).toBe('{"x":1.0}');
    expect(checkClass("f", "num", jsonValue("1e+21")).ok).toBe(true);
    expect(checkClass("f", "text", jsonValue("1.0"))).toEqual({ ok: false, error: { path: "f", reason: "must be a string" } });
  });

  test("bad_converts_into_invalid_input", () => {
    const error = badError(badAt("lines[0].qty", "must be at least 1"));
    expect(errorStatus(error)).toBe(400);
    expect(errorBody(error).error.code).toBe("invalid_input");
    expect(errorBody(error).error.fields).toEqual({ "lines.0.qty": "must be at least 1" });
  });
});
