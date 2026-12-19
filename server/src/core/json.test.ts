import { describe, expect, test } from "bun:test";

import { f64, formatF64, JsonError, jsonText, num, parseJson, parseJsonKeepingNumbers, parseJsonLossless, sortKeys } from "./json.ts";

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
      '{"a":{"b":1000.0,"c":-0.0,"y":1.0},"big":12345678901234567890,"huge":1.2345678901234567e+23,"neg":-9223372036854775808,"s":"x","z":1}',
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
    expect(() => parseJson("[1e400]")).toThrow("number out of range");
  });
});

describe("serde_json reader and writer", () => {
  test("jsonText writes maps with index-like keys in BTreeMap order", () => {
    expect(jsonText(parseJson('{"9":2,"10":1,"1234567890":4,"a":3}'))).toBe('{"10":1,"1234567890":4,"9":2,"a":3}');
    expect(jsonText({ b: 1, a: [undefined, () => 1, 2n], c: undefined })).toBe('{"b":1,"a":[null,null,2]}');
  });

  test("parse errors are serde_json's, with line and column", () => {
    const cases: [string, string][] = [
      ["", "EOF while parsing a value at line 1 column 0"],
      ["{", "EOF while parsing an object at line 1 column 1"],
      ["[1,]", "trailing comma at line 1 column 4"],
      ['{"a" 1}', "expected `:` at line 1 column 6"],
      ["[1 2]", "expected `,` or `]` at line 1 column 4"],
      ["\n  tru", "EOF while parsing a value at line 2 column 5"],
      ["\n  trx", "expected ident at line 2 column 5"],
      ['"\\ud800"', "unexpected end of hex escape at line 1 column 8"],
      ['"\\udc00"', "lone leading surrogate in hex escape at line 1 column 7"],
      ["01", "invalid number at line 1 column 2"],
      ["[] x", "trailing characters at line 1 column 4"],
      ["1e400", "number out of range at line 1 column 5"],
      [`${"[".repeat(128)}${"]".repeat(128)}`, "recursion limit exceeded at line 1 column 128"],
    ];
    for (const [text, message] of cases) {
      let thrown: unknown;
      try {
        parseJson(text);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(JsonError);
      expect((thrown as JsonError).message).toBe(message);
    }
  });

  test("floats parse as serde_json does without float_roundtrip", () => {
    expect(jsonText(parseJson("[2.2250738585072011e-308,0.1,7.0,1e16]"))).toBe("[2.2250738585072014e-308,0.1,7.0,1e+16]");
  });
});
