import { describe, expect, test } from "bun:test";

import { F64, jsonText, jsonTextPretty, parseJson, rawJson, sortKeys } from "./json.ts";

describe("jsonTextPretty (serde_json::to_string_pretty)", () => {
  test("two-space indent, `\"key\": value`, empty containers on one line", () => {
    const value = { b: [1, "x", null, true], a: { c: [], d: {} }, e: [[], [{}]] };
    expect(jsonTextPretty(value)).toBe(JSON.stringify(value, null, 2));
    expect(jsonTextPretty(value)).toBe(
      '{\n  "b": [\n    1,\n    "x",\n    null,\n    true\n  ],\n  "a": {\n    "c": [],\n    "d": {}\n  },\n' +
        '  "e": [\n    [],\n    [\n      {}\n    ]\n  ]\n}',
    );
  });

  test("scalars, F64, bigint and RawJson as jsonText writes them", () => {
    expect(jsonTextPretty(7)).toBe("7");
    expect(jsonTextPretty("s")).toBe('"s"');
    expect(jsonTextPretty({ f: new F64(1e17), n: 9007199254740993n, r: rawJson('{"k":[1,2]}') })).toBe(
      '{\n  "f": 1e+17,\n  "n": 9007199254740993,\n  "r": {"k":[1,2]}\n}',
    );
  });

  test("key order and undefined fields follow jsonText", () => {
    const value = { z: 1, "10": 2, "2": 3, u: undefined };
    expect(jsonTextPretty(value).replaceAll(/\s+/g, "")).toBe(jsonText(value));
  });
});

describe("sortKeys", () => {
  test("a __proto__ key stays a key, and RawJson passes through", () => {
    expect(jsonText(sortKeys(parseJson('{"__proto__":{"x":1},"a":2}')))).toBe('{"__proto__":{"x":1},"a":2}');
    expect(jsonText(sortKeys({ b: rawJson("[1]"), a: 1 }))).toBe('{"a":1,"b":[1]}');
  });
});
