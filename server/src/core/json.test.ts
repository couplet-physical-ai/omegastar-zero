import { describe, expect, test } from "bun:test";

import {
  DUPLICATE_KEYS,
  ENTRIES,
  F64,
  f64,
  formatF64,
  JsonError,
  jsonPosition,
  jsonText,
  jsonTextPretty,
  num,
  parseJson,
  parseJsonBytes,
  parseJsonBytesOrdered,
  parseJsonKeepingNumbers,
  parseJsonLossless,
  parseJsonOrdered,
  readValue,
  sortedValue,
  sortKeys,
  valueOfFloat,
} from "./json.ts";

describe("json", () => {
  test("f64 is written as ryu writes it", () => {
    const cases: [number, string][] = [
      [0, "0.0"],
      [-0, "-0.0"],
      [1, "1.0"],
      [-2.5, "-2.5"],
      [0.1, "0.1"],
      [1234.5678, "1234.5678"],
      [1e15, "1000000000000000.0"],
      [1e16, "1e+16"],
      [1.5e16, "1.5e+16"],
      [1.2345678901234568e17, "1.2345678901234568e+17"],
      [544431068535091.6, "544431068535091.6"],
      [-5942736479622170, "-5942736479622170.0"],
      [2 ** -25, "2.9802322387695312e-8"],
      [43210, "43210.0"],
      [0.001234, "0.001234"],
      [0.0001, "0.0001"],
      [0.00001, "0.00001"],
      [0.000001, "1e-6"],
      [1.5e-7, "1.5e-7"],
      [1e21, "1e+21"],
      [5e-324, "5e-324"],
      [Number.MAX_VALUE, "1.7976931348623157e+308"],
      [Number.NaN, "null"],
      [Number.POSITIVE_INFINITY, "null"],
    ];
    for (const [n, text] of cases) expect(formatF64(n)).toBe(text);
  });

  test("json text keeps serde's shape with f64 fields", () => {
    expect(jsonText({ a: f64(1), b: [f64(0.5), 2], c: "x\u0001", d: undefined, e: null })).toBe(
      '{"a":1.0,"b":[0.5,2],"c":"x\\u0001","e":null}',
    );
    expect(jsonText(f64(3))).toBe("3.0");
  });

  test("f64 markers work with plain JSON.stringify", () => {
    expect(JSON.stringify({ a: f64(2), b: f64(Number.NaN) })).toBe('{"a":2.0,"b":null}');
  });

  test("parseJson reads text as serde_json::Value", () => {
    const text = '{"z":1,"a":{"y":1.0,"b":1e3,"c":-0},"big":12345678901234567890,"neg":-9223372036854775808,"huge":123456789012345678901234,"s":"x"}';
    expect(jsonText(parseJson(text))).toBe(
      '{"a":{"b":1000.0,"c":-0.0,"y":1.0},"big":12345678901234567890,"huge":1.2345678901234569e+23,"neg":-9223372036854775808,"s":"x","z":1}',
    );
    const lossless = parseJsonLossless('{"b":1.0,"a":9007199254740993,"c":1.5,"d":0.000001}') as Record<string, unknown>;
    expect(Object.keys(lossless)).toEqual(["a", "b", "c", "d"]);
    expect(lossless["c"]).toBe(1.5);
    expect(num(lossless["b"])).toBe(1);
    expect(+(lossless["b"] as number) + 1).toBe(2);
    expect(num(lossless["a"])).toBe(9007199254740992);
    expect(JSON.stringify(lossless)).toBe('{"a":9007199254740993,"b":1.0,"c":1.5,"d":1e-6}');
  });

  test("sortKeys orders keys as a BTreeMap", () => {
    expect(JSON.stringify(sortKeys({ b: 1, a: { d: [{ z: 1, y: 2 }], c: 2 }, B: 0 }))).toBe(
      '{"B":0,"a":{"c":2,"d":[{"y":2,"z":1}]},"b":1}',
    );
    expect(jsonText({ n: 2n ** 63n })).toBe('{"n":9223372036854775808}');
  });

  test("parseJsonKeepingNumbers re-emits numbers and key order byte for byte", () => {
    const text = '{"z":1.50,"a":1e3,"n":12345678901234567890,"k":7,"neg":-0}';
    expect(JSON.stringify(parseJsonKeepingNumbers(text))).toBe(text);
  });

  test("serde's edge numbers: -0 is -0.0, out of range fails", () => {
    expect(JSON.stringify(parseJson('{"a":-0,"b":0}'))).toBe('{"a":-0.0,"b":0}');
    expect(() => parseJson("[1e400]")).toThrow(JsonError);
  });
});

describe("serde_json reader and writer", () => {
  test("jsonText writes maps with index-like keys in BTreeMap order", () => {
    expect(jsonText(parseJson('{"9":2,"10":1,"1234567890":4,"a":3}'))).toBe('{"10":1,"1234567890":4,"9":2,"a":3}');
    expect(jsonText({ b: 1, a: [undefined, () => 1, 2n], c: undefined })).toBe('{"b":1,"a":[null,null,2]}');
  });

  test("parse errors are JsonErrors: syntax or eof, with the parser's text and a line and column", () => {
    const cases: [string, "syntax" | "eof", number, number][] = [
      ["", "eof", 1, 0],
      ["{", "eof", 1, 1],
      ["[1,]", "syntax", 1, 4],
      ['{"a" 1}', "syntax", 1, 6],
      ["[1 2]", "syntax", 1, 4],
      ["\n  trx", "syntax", 2, 3],
      ["01", "syntax", 1, 2],
      ["[] x", "syntax", 1, 4],
      ['"a\u0001"', "syntax", 1, 3],
      ["\ufeff{}", "syntax", 1, 1],
    ];
    for (const [text, category, line, column] of cases) {
      const thrown = failure(() => parseJson(text));
      expect(thrown).toBeInstanceOf(JsonError);
      expect(thrown).toBeInstanceOf(SyntaxError);
      expect([text, thrown.category, thrown.line, thrown.column]).toEqual([text, category, line, column]);
      expect(thrown.message).toBe(`${thrown.code} at line ${line} column ${column}`);
    }
  });

  test("serde_json's refusals JSON.parse lacks are syntax errors at serde's positions", () => {
    const surrogate = "unpaired surrogate in a \\u escape";
    const range = "number does not fit in a 64-bit float";
    const depth = "nested more than 127 levels deep";
    const cases: [string, string, number][] = [
      ['"\\ud800"', surrogate, 7],
      ['"\\udc00"', surrogate, 7],
      ['["\\ud800\\u0041"]', surrogate, 14],
      ["1e400", range, 5],
      ["[-1e309]", range, 7],
      [`[${"9".repeat(400)}]`, range, 401],
      ['{"a":1e400,"a":1}', range, 10],
      [`${"[".repeat(128)}${"]".repeat(128)}`, depth, 128],
      [`${'{"a":'.repeat(128)}1${"}".repeat(128)}`, depth, 636],
    ];
    for (const [text, code, column] of cases) {
      const thrown = failure(() => parseJson(text));
      expect([thrown.category, thrown.code, thrown.line, thrown.column]).toEqual(["syntax", code, 1, column]);
    }
    expect(jsonText(parseJson(`${"[".repeat(127)}${"]".repeat(127)}`))).toBe(`${"[".repeat(127)}${"]".repeat(127)}`);
    expect(parseJson('["\\ud83d\\ude00","\\\\ud800","1e400"]')).toEqual(["\u{1f600}", "\\ud800", "1e400"]);
    expect(jsonText(parseJson("[1e-400,-1e-400,0e999999999999]"))).toBe("[0.0,-0.0,0.0]");
  });

  test("jsonPosition counts lines and bytes as serde_json", () => {
    expect(jsonPosition("ab\ncé", 6)).toEqual({ line: 2, column: 3 });
    expect(jsonPosition(new TextEncoder().encode("x"), 0)).toEqual({ line: 1, column: 0 });
  });

  test("parseJsonBytes needs UTF-8 and refuses a byte order mark", () => {
    expect(parseJsonBytes(new TextEncoder().encode('{"b":"\u00e9","a":1}'))).toEqual({ a: 1, b: "é" });
    expect(readValue(new TextEncoder().encode("[1.0]"))).toEqual([f64(1)]);
    const invalid = failure(() => parseJsonBytes(Uint8Array.from([0x22, 0xff, 0x22])));
    expect([invalid.category, invalid.line, invalid.column]).toEqual(["syntax", 0, 0]);
    expect(failure(() => parseJsonBytes(Uint8Array.from([0xef, 0xbb, 0xbf, 0x31]))).category).toBe("syntax");
  });

  test("floats are the correctly rounded double (serde's last-bit rounding is not kept)", () => {
    expect(jsonText(parseJson("[2.2250738585072011e-308,0.1,7.0,1e16]"))).toBe("[2.225073858507201e-308,0.1,7.0,1e+16]");
    expect(jsonText(parseJson("[100000000000000000000000.5,0.9566666666666667]"))).toBe("[1.0000000000000001e+23,0.9566666666666667]");
  });

  test("integers are exact within u64 and i64, f64 beyond", () => {
    const text =
      "[9007199254740991,9007199254740992,9007199254740993,-9007199254740993,18446744073709551615," +
      "18446744073709551616,-9223372036854775808,-9223372036854775809,1234567890123456,-0,0]";
    const value = parseJson(text) as unknown[];
    expect(jsonText(value)).toBe(
      "[9007199254740991,9007199254740992,9007199254740993,-9007199254740993,18446744073709551615," +
        "1.8446744073709552e+19,-9223372036854775808,-9.223372036854776e+18,1234567890123456,-0.0,0]",
    );
    expect(value[0]).toBe(9007199254740991);
    expect(JSON.isRawJSON(value[1])).toBe(true);
    expect(value[5]).toBeInstanceOf(F64);
    expect(JSON.stringify(value)).toBe(jsonText(value));
  });

  test("float tokens are F64 where JSON.stringify would write them otherwise", () => {
    const value = parseJson("[1.5,1.0,1e2,1e21,0.000001,0.0000012,0.00001,1e-7,1.0000000000000001,-0.0,12345678901234.5]") as unknown[];
    expect(value.map((v) => (v instanceof F64 ? "F64" : typeof v))).toEqual([
      "number",
      "F64",
      "F64",
      "number",
      "F64",
      "F64",
      "number",
      "number",
      "F64",
      "F64",
      "number",
    ]);
    expect(jsonText(value)).toBe("[1.5,1.0,100.0,1e+21,1e-6,1.2e-6,0.00001,1e-7,1.0,-0.0,12345678901234.5]");
    for (const f of [0, -0, 1, 1e16, 1e20, 1e21, 1e300, 1e-5, 9e-6, 1e-6, 9e-7, 0.5, 5e-324, 2 ** 60]) {
      const v = valueOfFloat(f);
      expect([f, jsonText(v)]).toEqual([f, formatF64(f)]);
      expect([f, JSON.stringify(v)]).toEqual([f, formatF64(f)]);
    }
  });

  test("keys in BTreeMap order, also when numbers need their text and keys or duplicates move them", () => {
    const text = '{"b":[1.0,{"z":2.0,"y":-0}],"1":1e2,"0":{"x":9007199254740993},"a":1.5,"b":[3.0],"\\ud83d\\ude00":1,"\\uffff":2}';
    const expected = '{"0":{"x":9007199254740993},"1":100.0,"a":1.5,"b":[3.0],"\uffff":2,"😀":1}';
    expect(jsonText(parseJson(text))).toBe(expected);
    expect(jsonText(parseJson('{"a":1.0,"a":2.0,"b":[1e3,{"c":2.5,"c":-0}]}'))).toBe('{"a":2.0,"b":[1000.0,{"c":-0.0}]}');
    expect(jsonTextPretty(parseJson('{"b":{},"a":[]}'))).toBe('{\n  "a": [],\n  "b": {}\n}');
    const proto = parseJson('{"__proto__":{"x":1.0},"a":2}') as Record<string, unknown>;
    expect(Object.getPrototypeOf(proto)).toBe(Object.prototype);
    expect(jsonText(proto)).toBe('{"__proto__":{"x":1.0},"a":2}');
    expect(jsonText(parseJson("7.0"))).toBe("7.0");
    expect(jsonText(parseJson(' "s" '))).toBe('"s"');
  });
});

function failure(run: () => unknown): JsonError {
  try {
    run();
  } catch (e) {
    if (e instanceof JsonError) return e;
    throw e;
  }
  throw new Error("no error");
}

/// Each object's repeated keys, by path.
function repeated(value: unknown, path = "$", out: Record<string, string[]> = {}): Record<string, string[]> {
  if (value === null || typeof value !== "object" || value instanceof F64 || JSON.isRawJSON(value)) return out;
  const keys = (value as { [DUPLICATE_KEYS]?: Set<string> })[DUPLICATE_KEYS];
  if (keys !== undefined) out[path] = [...keys];
  for (const [k, item] of Object.entries(value)) repeated(item, `${path}.${k}`, out);
  return out;
}

describe("repeated keys", () => {
  test("the last value wins and the object lists the repeated keys", () => {
    const cases: [string, string, Record<string, string[]>][] = [
      ['{"a":1,"b":2}', '{"a":1,"b":2}', {}],
      ['{"a":1,"a":2}', '{"a":2}', { $: ["a"] }],
      ['{"x":{"b":[],"b":[]},"y":1.5e3}', '{"x":{"b":[]},"y":1500.0}', { "$.x": ["b"] }],
      ['[{"k":"v","k":"w","\\u0000":1},{"1":2,"0":3,"0":4}]', '[{"\\u0000":1,"k":"w"},{"0":4,"1":2}]', { "$.0": ["k"], "$.1": ["0"] }],
      // A dropped value's own repeats are gone with it.
      ['{"a":{"d":1,"d":2},"a":{"e":1}}', '{"a":{"e":1}}', { $: ["a"] }],
      ['{"__proto__":1,"__proto__":{"x":1}}', '{"__proto__":{"x":1}}', { $: ["__proto__"] }],
      ['{"q":"a:\\"b","q":9007199254740993}', '{"q":9007199254740993}', { $: ["q"] }],
    ];
    for (const [text, written, keys] of cases) {
      const value = parseJson(text);
      expect(jsonText(value), text).toBe(written);
      expect(repeated(value), text).toEqual(keys);
      expect(Object.keys(value as object)).not.toContain(DUPLICATE_KEYS);
    }
  });
});

/// Each object's members in the order `parseJsonOrdered` gives them (`ENTRIES` where it lists them), by path.
function members(value: unknown, path = "$", out: Record<string, string[]> = {}): Record<string, string[]> {
  if (value === null || typeof value !== "object" || value instanceof F64 || JSON.isRawJSON(value)) return out;
  if (!Array.isArray(value)) {
    const listed = (value as { [ENTRIES]?: [string, unknown][] })[ENTRIES];
    out[path] = (listed ?? Object.entries(value)).map(([k]) => k);
  }
  for (const [k, item] of Object.entries(value)) members(item, `${path}.${k}`, out);
  return out;
}

/// Whether some object of `value` lists its members in `ENTRIES`.
function listsEntries(value: unknown): boolean {
  if (value === null || typeof value !== "object" || value instanceof F64 || JSON.isRawJSON(value)) return false;
  if (Object.hasOwn(value, ENTRIES)) return true;
  return Object.values(value).some(listsEntries);
}

describe("text order", () => {
  test("objects keep their members in text order, repeated and index-like keys listed in ENTRIES", () => {
    const cases: [string, Record<string, string[]>, boolean][] = [
      ['{"b":1,"a":{"d":2,"c":3}}', { $: ["b", "a"], "$.a": ["d", "c"] }, false],
      ['{"b":1,"2":2,"10":3,"1":4}', { $: ["b", "2", "10", "1"] }, true],
      ['{"a":1,"b":2,"a":3}', { $: ["a", "b", "a"] }, true],
      ['[{"z":1.0,"y":12345678901234567890},{"x":-0,"x":1e2}]', { "$.0": ["z", "y"], "$.1": ["x", "x"] }, true],
      ['{"q":{"k":"a:\\"b","k":9007199254740993},"p":[{"1":0}]}', { $: ["q", "p"], "$.q": ["k", "k"], "$.p.0": ["1"] }, true],
    ];
    for (const [text, order, listed] of cases) {
      const value = parseJsonOrdered(text);
      expect(members(value), text).toEqual(order);
      expect(JSON.stringify(value).includes("ENTRIES"), text).toBe(false);
      // `sortedValue` gives exactly `parseJson`'s value: BTreeMap order, the last of a repeated key, exact numbers.
      expect(jsonText(sortedValue(value)), text).toBe(jsonText(parseJson(text)));
      expect(sortedValue(value), text).toEqual(parseJson(text) as never);
      expect(listsEntries(value), text).toBe(listed);
    }
    const twice = parseJsonOrdered('{"a":{"x":1},"a":{"y":2}}') as Record<string | symbol, unknown>;
    expect(twice["a"]).toEqual({ y: 2 });
    expect(twice[ENTRIES]).toEqual([
      ["a", { x: 1 }],
      ["a", { y: 2 }],
    ]);
  });

  test("sortedValue copies only what changes and never touches its input", () => {
    const sorted = parseJsonOrdered('{"a":[1,{"b":2}],"c":{"d":null}}');
    expect(sortedValue(sorted)).toBe(sorted);
    const text = '{"b":[{"y":1,"x":2}],"a":{"a":1}}';
    const value = parseJsonOrdered(text) as Record<string, unknown>;
    const inner = value["a"];
    const out = sortedValue(value) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["a", "b"]);
    expect(out["a"]).toBe(inner);
    expect(Object.keys((value["b"] as Record<string, unknown>[])[0] as object)).toEqual(["y", "x"]);
    expect(jsonText(out)).toBe('{"a":{"a":1},"b":[{"x":2,"y":1}]}');
  });

  test("the ordered reader refuses what parseJson refuses, with the same error", () => {
    const texts = ["", "{", '{"a":1e400}', `${"[".repeat(128)}${"]".repeat(128)}`, '"\\ud800"', "[1,]", '{"a" 1}'];
    for (const text of texts) {
      let want: unknown;
      try {
        parseJson(text);
      } catch (e) {
        want = e;
      }
      expect(want, text).toBeInstanceOf(JsonError);
      expect(() => parseJsonOrdered(text), text).toThrow((want as JsonError).message);
    }
    expect(() => parseJsonBytesOrdered(Uint8Array.from([0x22, 0xff, 0x22]))).toThrow(JsonError);
    expect(parseJsonBytesOrdered(new TextEncoder().encode('{"b":1,"a":2}'))).toEqual({ b: 1, a: 2 });
  });
});
