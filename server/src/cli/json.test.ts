import { describe, expect, test } from "bun:test";

import * as core from "../core/json.ts";

import {
  F64,
  JsonError,
  asArray,
  asBool,
  asF64,
  asI64,
  asObject,
  asStr,
  asU64,
  f64,
  formatF64,
  get,
  integerOf,
  isNull,
  isNumber,
  isObject,
  type Json,
  type JsonObject,
  jsonEqual,
  keysOf,
  parseJson,
  parseJsonBytes,
  pointer,
} from "./json.ts";

// The CLI prints every value through core's writer, keys in BTreeMap order, as these two do.
const toJsonCompact = (value: unknown): string => core.jsonText(core.sortKeys(value));
const toJsonPretty = (value: unknown): string => core.jsonTextPretty(core.sortKeys(value));

type Expected = { compact: string; pretty: string } | "rejected";

// These are expected results from serde_json 1.0.157 and zmij 1.0.23.
// The build has neither `preserve_order` nor `float_roundtrip`.
// For each text, we record `Value::to_string` and `to_string_pretty`.
// Invalid texts are marked `rejected`.
// `JsonError` carries the parser's message, which this test does not assert.
const CASES: [string, Expected][] = [
  ["0", { compact: "0", pretty: "0" }],
  ["-0", { compact: "-0.0", pretty: "-0.0" }],
  ["1", { compact: "1", pretty: "1" }],
  ["-1", { compact: "-1", pretty: "-1" }],
  ["9007199254740991", { compact: "9007199254740991", pretty: "9007199254740991" }],
  ["9007199254740993", { compact: "9007199254740993", pretty: "9007199254740993" }],
  ["18446744073709551615", { compact: "18446744073709551615", pretty: "18446744073709551615" }],
  ["18446744073709551616", { compact: "1.8446744073709552e+19", pretty: "1.8446744073709552e+19" }],
  ["-9223372036854775808", { compact: "-9223372036854775808", pretty: "-9223372036854775808" }],
  ["-9223372036854775809", { compact: "-9.223372036854776e+18", pretty: "-9.223372036854776e+18" }],
  ["1.0", { compact: "1.0", pretty: "1.0" }],
  ["1.5", { compact: "1.5", pretty: "1.5" }],
  ["2.50", { compact: "2.5", pretty: "2.5" }],
  ["1e17", { compact: "1e+17", pretty: "1e+17" }],
  ["1E17", { compact: "1e+17", pretty: "1e+17" }],
  ["1e+17", { compact: "1e+17", pretty: "1e+17" }],
  ["1e16", { compact: "1e+16", pretty: "1e+16" }],
  ["1e15", { compact: "1000000000000000.0", pretty: "1000000000000000.0" }],
  ["1e-7", { compact: "1e-7", pretty: "1e-7" }],
  ["1e-6", { compact: "1e-6", pretty: "1e-6" }],
  ["0.00001", { compact: "0.00001", pretty: "0.00001" }],
  ["0.0001", { compact: "0.0001", pretty: "0.0001" }],
  ["0.1", { compact: "0.1", pretty: "0.1" }],
  ["12.5e3", { compact: "12500.0", pretty: "12500.0" }],
  ["1.234e33", { compact: "1.234e+33", pretty: "1.234e+33" }],
  ["1e300", { compact: "1e+300", pretty: "1e+300" }],
  ["5e-324", { compact: "5e-324", pretty: "5e-324" }],
  ["1.7976931348623157e308", { compact: "1.7976931348623157e+308", pretty: "1.7976931348623157e+308" }],
  ["123456789012345678901234567890", { compact: "1.2345678901234568e+29", pretty: "1.2345678901234568e+29" }],
  ["0.123456789012345678901234567890", { compact: "0.12345678901234568", pretty: "0.12345678901234568" }],
  ["3.14159265358979323846", { compact: "3.141592653589793", pretty: "3.141592653589793" }],
  ["1e21", { compact: "1e+21", pretty: "1e+21" }],
  ["-1e21", { compact: "-1e+21", pretty: "-1e+21" }],
  ["100000000000000000000", { compact: "1e+20", pretty: "1e+20" }],
  ["1e-400", { compact: "0.0", pretty: "0.0" }],
  ["0e99999999999", { compact: "0.0", pretty: "0.0" }],
  ["-0.0", { compact: "-0.0", pretty: "-0.0" }],
  ["123e-2", { compact: "1.23", pretty: "1.23" }],
  // Accepted EDGE: JSON.parse rounds this subnormal to the nearest double; serde_json (no float_roundtrip) read one bit higher.
  ["2.2250738585072011e-308", { compact: "2.225073858507201e-308", pretty: "2.225073858507201e-308" }],
  ["1e309", "rejected"],
  ["1e99999999999", "rejected"],
  ["-1e99999999999", "rejected"],
  ["", "rejected"],
  ["  ", "rejected"],
  ["[", "rejected"],
  ["[1", "rejected"],
  ["[1,", "rejected"],
  ["[1,]", "rejected"],
  ["[1 2]", "rejected"],
  ["{", "rejected"],
  ["{\"a\"", "rejected"],
  ["{\"a\":", "rejected"],
  ["{\"a\":1,}", "rejected"],
  ["{\"a\" 1}", "rejected"],
  ["{1:2}", "rejected"],
  ["nul", "rejected"],
  ["nulx", "rejected"],
  ["x", "rejected"],
  ["\"abc", "rejected"],
  ["\"a\\x\"", "rejected"],
  ["\"\\u12\"", "rejected"],
  ["\"\\u12g4\"", "rejected"],
  ["\"\\ud800\"", "rejected"],
  ["\"\\ud800x\"", "rejected"],
  ["\"\\udc00\"", "rejected"],
  ["\"a\tb\"", "rejected"],
  ["[1]x", "rejected"],
  ["01", "rejected"],
  ["1.", "rejected"],
  ["1.e5", "rejected"],
  ["-", "rejected"],
  ["-a", "rejected"],
  ["1e", "rejected"],
  ["1e+", "rejected"],
  ["\n\n  [1,\n 2,\n x]", "rejected"],
  ["[1,2]]", "rejected"],
  ["{}}", "rejected"],
  ["﻿1", "rejected"],
  ["\"\\ud83d\\ude00\"", { compact: "\"😀\"", pretty: "\"😀\"" }],
  ["\"\\u0000\\u001f\\u007f\\b\\f\\/\\n\\r\\t\\\"\\\\\"", { compact: "\"\\u0000\\u001f\\b\\f/\\n\\r\\t\\\"\\\\\"", pretty: "\"\\u0000\\u001f\\b\\f/\\n\\r\\t\\\"\\\\\"" }],
  ["{\"a\":1,\"a\":2}", { compact: "{\"a\":2}", pretty: "{\n  \"a\": 2\n}" }],
  ["[]", { compact: "[]", pretty: "[]" }],
  ["{}", { compact: "{}", pretty: "{}" }],
  ["[[],{}]", { compact: "[[],{}]", pretty: "[\n  [],\n  {}\n]" }],
  ["{\"z\":1,\"é\":2,\"Z\":3,\"𐀀\":4,\"￿\":5,\"a\":{\"y\":[],\"x\":{}},\"b\":[1,[2,{\"c\":null}]],\"t\":true,\"f\":false}", { compact: "{\"Z\":3,\"a\":{\"x\":{},\"y\":[]},\"b\":[1,[2,{\"c\":null}]],\"f\":false,\"t\":true,\"z\":1,\"é\":2,\"￿\":5,\"𐀀\":4}", pretty: "{\n  \"Z\": 3,\n  \"a\": {\n    \"x\": {},\n    \"y\": []\n  },\n  \"b\": [\n    1,\n    [\n      2,\n      {\n        \"c\": null\n      }\n    ]\n  ],\n  \"f\": false,\n  \"t\": true,\n  \"z\": 1,\n  \"é\": 2,\n  \"￿\": 5,\n  \"𐀀\": 4\n}" }],
  ["[1.0,-0.0,1e17,0.5]", { compact: "[1.0,-0.0,1e+17,0.5]", pretty: "[\n  1.0,\n  -0.0,\n  1e+17,\n  0.5\n]" }],
  ["[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]", "rejected"],
];

// f64 values and serde_json's text for them.
const FLOATS: [number, string][] = 
[[1,"1.0"],[1.5,"1.5"],[0.1,"0.1"],[100,"100.0"],[1000000000000000,"1000000000000000.0"],[10000000000000000,"1e+16"],[100000000000000000,"1e+17"],[0.00001,"0.00001"],[0.000001,"1e-6"],[1e-7,"1e-7"],[1.234e+33,"1.234e+33"],[5e-324,"5e-324"],[1.7976931348623157e+308,"1.7976931348623157e+308"],[123456.789,"123456.789"],[-2.5,"-2.5"],[0.30000000000000004,"0.30000000000000004"],[9007199254740992,"9007199254740992.0"],[18446744073709552000,"1.8446744073709552e+19"],[1e+21,"1e+21"],[1e+100,"1e+100"],[1.5e-300,"1.5e-300"],[1e+23,"1e+23"]]
;

describe("serde_json parity", () => {
  test.each(CASES)("%j", (text, expected) => {
    if (expected === "rejected") {
      expect(() => parseJson(text)).toThrow(JsonError);
      return;
    }
    const value = parseJson(text);
    expect(toJsonCompact(value)).toBe(expected.compact);
    expect(toJsonPretty(value)).toBe(expected.pretty);
  });

  test.each(FLOATS)("float %p prints as %p", (value, text) => {
    expect(formatF64(value)).toBe(text);
    expect(toJsonCompact(new F64(value))).toBe(text);
  });
});

describe("values", () => {
  test("numbers keep their kind", () => {
    expect(parseJson("1")).toBe(1);
    expect(parseJson("1.5")).toBe(1.5);
    expect(parseJson("1.0")).toEqual(new F64(1));
    expect(parseJson("1e17")).toEqual(new F64(1e17));
    expect(parseJson("-0")).toEqual(new F64(-0));
    expect(parseJson("9007199254740993")).toEqual(JSON.rawJSON("9007199254740993"));
    expect(parseJson("-9223372036854775808")).toEqual(JSON.rawJSON("-9223372036854775808"));
    expect(parseJson("1e21")).toBe(1e21);
    expect(toJsonCompact(1e21)).toBe("1e+21");
    // Integers past 2^53 are raw JSON from the parser or bigints, never plain numbers.
    expect(toJsonCompact(2n ** 60n)).toBe("1152921504606846976");
    expect(toJsonCompact(-0)).toBe("0");
    expect(toJsonCompact(0.5)).toBe("0.5");
    expect(toJsonCompact(Number.NaN)).toBe("null");
  });

  test("printing sorts keys by bytes and skips undefined fields", () => {
    expect(toJsonCompact({ b: 1, a: undefined, "\u{10000}": 2, "\uffff": 3, B: [undefined] })).toBe(
      '{"B":[null],"b":1,"\uffff":3,"\u{10000}":2}',
    );
    expect(core.compareUtf8("\uffff", "\u{10000}")).toBeLessThan(0);
    expect(core.compareUtf8("a", "ab")).toBeLessThan(0);
    expect(core.compareUtf8("b", "b")).toBe(0);
    expect(keysOf({ b: 1, a: undefined, "\u{10000}": 2, "\uffff": 3, B: [] } as unknown as JsonObject)).toEqual(["B", "b", "\uffff", "\u{10000}"]);
    expect(toJsonPretty({ a: [], b: {}, c: [1, { d: null }] })).toBe(
      '{\n  "a": [],\n  "b": {},\n  "c": [\n    1,\n    {\n      "d": null\n    }\n  ]\n}',
    );
  });

  test("strings escape as serde_json does", () => {
    expect(toJsonCompact('a"b\\c\u0000\u0008\u0009\u000a\u000b\u000c\u000d\u001f\u007f\u2028é/')).toBe(
      '"a\\"b\\\\c\\u0000\\b\\t\\n\\u000b\\f\\r\\u001f\u007f\u2028é/"',
    );
  });

  test("a __proto__ key is a plain key", () => {
    const value = parseJson('{"__proto__":{"x":1},"a":2}');
    expect(get(value, "__proto__")).toEqual({ x: 1 });
    expect(toJsonCompact(value)).toBe('{"__proto__":{"x":1},"a":2}');
    // Request bodies built by the dynamic commands keep such a key too.
    const built: Record<string, unknown> = { b: 1 };
    Object.defineProperty(built, "__proto__", { value: [1], enumerable: true, writable: true, configurable: true });
    expect(toJsonCompact(built)).toBe('{"__proto__":[1],"b":1}');
    expect(toJsonPretty(built)).toBe('{\n  "__proto__": [\n    1\n  ],\n  "b": 1\n}');
  });

  test("bytes must be UTF-8 inside strings", () => {
    expect(parseJsonBytes(new TextEncoder().encode('"é"'))).toBe("é");
    expect(() => parseJsonBytes(Uint8Array.from([0x22, 0xff, 0x22]))).toThrow(JsonError);
    expect(() => parseJsonBytes(Uint8Array.from([0x22, 0x61, 0x62, 0xff, 0x22]))).toThrow(JsonError);
    expect(() => parseJsonBytes(Uint8Array.from([0x22, 0x61, 0x5c, 0x6e, 0xff, 0x62, 0x22]))).toThrow(JsonError);
  });

  test("readers follow serde_json's Value accessors", () => {
    const value = parseJson('{"a":{"b":[10,"x",{"c~/d":true}]},"n":null,"f":1.5,"big":18446744073709551615}') as Json;
    expect(pointer(value, "")).toBe(value);
    expect(pointer(value, "a")).toBeUndefined();
    expect(pointer(value, "/a/b/0")).toBe(10);
    expect(pointer(value, "/a/b/1")).toBe("x");
    expect(pointer(value, "/a/b/2/c~0~1d")).toBe(true);
    expect(pointer(value, "/a/b/01")).toBeUndefined();
    expect(pointer(value, "/a/b/+1")).toBeUndefined();
    expect(pointer(value, "/a/b/9")).toBeUndefined();
    expect(pointer(value, "/n")).toBeNull();
    expect(pointer(value, "/n/x")).toBeUndefined();
    expect(get(value, "n")).toBeNull();
    expect(get(value, "missing")).toBeUndefined();
    expect(get(value, "toString")).toBeUndefined();
    expect(get(pointer(value, "/a/b"), 1)).toBe("x");
    expect(asStr(get(value, "n"))).toBeUndefined();
    expect(asStr("s")).toBe("s");
    expect(asArray(pointer(value, "/a/b"))?.length).toBe(3);
    expect(asArray(value)).toBeUndefined();
    expect(isObject(value)).toBe(true);
    expect(isObject([])).toBe(false);
    expect(isObject(null)).toBe(false);
    expect(isObject(new F64(1))).toBe(false);
    expect(asObject("x")).toBeUndefined();
    expect(asBool(true)).toBe(true);
    expect(asBool(1)).toBeUndefined();
    expect(isNull(null)).toBe(true);
    expect(isNull(undefined)).toBe(true);
    expect(isNull(0)).toBe(false);
    expect(asI64(get(value, "f"))).toBeUndefined();
    expect(asI64(7)).toBe(7);
    expect(asI64(get(value, "big"))).toBeUndefined();
    expect(asU64(get(value, "big"))).toBe(Number(18446744073709551615n));
    expect(asU64(-1)).toBeUndefined();
    expect(asF64(get(value, "f"))).toBe(1.5);
    expect(asF64(new F64(2))).toBe(2);
    expect(asF64(3)).toBe(3);
    expect(asF64("3")).toBeUndefined();
  });

  test("equality tells integers from floats", () => {
    expect(jsonEqual(parseJson('{"a":[1,"x",null]}'), { a: [1, "x", null] })).toBe(true);
    expect(jsonEqual(1, new F64(1))).toBe(false);
    expect(jsonEqual(new F64(1), new F64(1))).toBe(true);
    expect(jsonEqual(1.5, new F64(1.5))).toBe(true);
    expect(jsonEqual(9007199254740993n, 9007199254740993n)).toBe(true);
    expect(jsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(jsonEqual([1], [1, 2])).toBe(false);
    expect(jsonEqual("1", 1)).toBe(false);
    expect(jsonEqual(null, null)).toBe(true);
  });
});

describe("one float implementation with core", () => {
  test("F64, f64 and formatF64 are core's", () => {
    expect(formatF64).toBe(core.formatF64);
    expect(F64).toBe(core.F64);
    expect(f64).toBe(core.f64);
    expect(parseJson("1.0")).toBeInstanceOf(core.F64);
    expect(core.f64(2)).toBeInstanceOf(F64);
  });

  test("F64 values from parseJson print through toJsonCompact as before", () => {
    const value = parseJson('{"b":[1.0,-0.0,1e17,1e-7,0.5,2],"a":100.0}');
    expect(get(value, "a")).toBeInstanceOf(F64);
    expect(toJsonCompact(value)).toBe('{"a":100.0,"b":[1.0,-0.0,1e+17,1e-7,0.5,2]}');
    expect(toJsonPretty(get(value, "a"))).toBe("100.0");
    expect(toJsonCompact([new F64(1), f64(1e21), core.f64(-0)])).toBe("[1.0,1e+21,-0.0]");
    // Core's F64 also writes serde's text through JSON.stringify.
    expect(JSON.stringify(get(value, "b"))).toBe("[1.0,-0.0,1e+17,1e-7,0.5,2]");
    expect(String(get(value, "a"))).toBe("100.0");
    expect(+(get(value, "a") as F64)).toBe(100);
  });

  test("values from core's parsers print through toJsonCompact", () => {
    expect(toJsonCompact(core.parseJson('{"b":18446744073709551615,"a":[1.0,1e17]}'))).toBe(
      '{"a":[1.0,1e+17],"b":18446744073709551615}',
    );
    expect(toJsonCompact(core.parseJsonKeepingNumbers("[1.50,1e17,7]"))).toBe("[1.50,1e17,7]");
    expect(isObject(JSON.rawJSON("1"))).toBe(false);
  });

  test("the parser and its error are core's", () => {
    expect(parseJson).toBe(core.parseJson);
    expect(parseJsonBytes).toBe(core.parseJsonBytes);
    expect(JsonError).toBe(core.JsonError);
    // Accepted EDGE: JSON.parse gives the correctly rounded subnormal (serde_json read 2.2250738585072014e-308).
    expect(toJsonCompact(parseJson("2.2250738585072011e-308"))).toBe("2.225073858507201e-308");
    expect(() => parseJson("[1,]")).toThrow(JsonError);
    expect(() => parseJson("[1,]")).toThrow(SyntaxError);
  });

  test("big integers are raw JSON text and read like serde's u64/i64", () => {
    const value = parseJson('{"u":18446744073709551615,"i":-9223372036854775808,"s":9007199254740993}');
    expect(get(value, "u")).toEqual(JSON.rawJSON("18446744073709551615"));
    expect(toJsonCompact(value)).toBe('{"i":-9223372036854775808,"s":9007199254740993,"u":18446744073709551615}');
    expect(toJsonPretty(get(value, "s"))).toBe("9007199254740993");
    expect(isNumber(get(value, "u"))).toBe(true);
    expect(integerOf(get(value, "u"))).toBe(18446744073709551615n);
    expect(integerOf(get(value, "i"))).toBe(-9223372036854775808n);
    expect(integerOf(7)).toBe(7n);
    expect(integerOf(1.5)).toBeUndefined();
    expect(integerOf(new F64(1))).toBeUndefined();
    expect(integerOf(9007199254740993n)).toBe(9007199254740993n);
    expect(integerOf("7")).toBeUndefined();
    expect(integerOf(core.parseJsonKeepingNumbers("1.50"))).toBeUndefined();
    expect(asU64(get(value, "s"))).toBe(9007199254740992);
    expect(asI64(get(value, "s"))).toBe(9007199254740992);
    expect(asI64(get(value, "i"))).toBe(-(2 ** 63));
    expect(asU64(get(value, "i"))).toBeUndefined();
    expect(asF64(get(value, "u"))).toBe(2 ** 64);
    expect(jsonEqual(get(value, "s"), 9007199254740993n)).toBe(true);
    expect(jsonEqual(get(value, "s"), JSON.rawJSON("9007199254740993"))).toBe(true);
    expect(jsonEqual(get(value, "s"), 9007199254740992n)).toBe(false);
    expect(jsonEqual(get(value, "s"), new F64(9007199254740992))).toBe(false);
    expect(jsonEqual(core.parseJsonKeepingNumbers("1.50"), 1.5)).toBe(true);
    expect(isObject(get(value, "u"))).toBe(false);
  });
});
