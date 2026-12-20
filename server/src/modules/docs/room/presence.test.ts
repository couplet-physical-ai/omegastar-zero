import { describe, expect, test } from "bun:test";

import { cursorOk, parseValue, writeValue } from "./presence.ts";

const json = (v: unknown) => parseValue(JSON.stringify(v));
const at = (client: string) =>
  cursorOk(parseValue(`{"anchor":{"item":{"client":${client},"clock":0}},"head":{"tname":"t"}}`));

describe("presence", () => {
  test("cursors need two relative positions", () => {
    const pos = { type: { client: 1, clock: 2 }, tname: null, item: null, assoc: 0 };
    expect(cursorOk(undefined)).toBe(true);
    expect(cursorOk(json(null))).toBe(true);
    expect(cursorOk(json({ anchor: pos, head: pos }))).toBe(true);
    expect(cursorOk(json({ anchor: { tname: "t" }, head: { item: { client: 3, clock: 0 } } }))).toBe(true);
    expect(cursorOk(json({ anchor: pos }))).toBe(false);
    expect(cursorOk(json({ anchor: pos, head: {} }))).toBe(false);
    expect(cursorOk(json({ anchor: pos, head: { tname: null, assoc: 0 } }))).toBe(false);
    expect(cursorOk(json({ anchor: pos, head: { tname: "t", item: 5 } }))).toBe(false);
    expect(cursorOk(json({ anchor: pos, head: { tname: "t", type: { client: -1, clock: 0 } } }))).toBe(false);
    expect(cursorOk(json({ anchor: pos, head: { tname: "x".repeat(65) } }))).toBe(false);
    expect(cursorOk(json({ anchor: pos, head: { tname: "t", assoc: "left" } }))).toBe(false);
    expect(cursorOk(parseValue(`{"anchor":{"tname":"t"},"head":{"item":{"client":9007199254740992,"clock":0}}}`))).toBe(
      false,
    );
    expect(cursorOk(json("cursor"))).toBe(false);
    expect(cursorOk(json({ anchor: 1, head: pos }))).toBe(false);
    // assoc may be any number, a float or a big integer too
    for (const assoc of ["1.0", "-0", "1e4", "18446744073709551616", "-9223372036854775808"]) {
      expect(cursorOk(parseValue(`{"anchor":{"tname":"t","assoc":${assoc}},"head":{"tname":"t"}}`)), assoc).toBe(true);
    }
  });

  test("ids are integers as serde reads them, never floats", () => {
    expect(at("7")).toBe(true);
    expect(at("0")).toBe(true);
    expect(at("9007199254740991")).toBe(true);
    expect(at("9007199254740992")).toBe(false);
    expect(at("18446744073709551615")).toBe(false);
    expect(at("7.0")).toBe(false);
    expect(at("7e0")).toBe(false);
    expect(at("7.5")).toBe(false);
    expect(at("1e21")).toBe(false);
    expect(at("-0")).toBe(false);
    expect(at("-7")).toBe(false);
    // 64 characters, counted as Unicode scalars (not UTF-16 units)
    expect(cursorOk(parseValue(`{"anchor":{"tname":"${"😀".repeat(64)}"},"head":{"tname":"t"}}`))).toBe(true);
    expect(cursorOk(parseValue(`{"anchor":{"tname":"${"😀".repeat(65)}"},"head":{"tname":"t"}}`))).toBe(false);
  });

  test("values read and write as serde_json does", () => {
    expect(writeValue(parseValue(' {"b":1,"a":[1.0,-0,2.5e3,1e21,"x\\u00e9\\n"],"10":true,"9":null} '))).toBe(
      '{"10":true,"9":null,"a":[1.0,-0.0,2500.0,1e+21,"xé\\n"],"b":1}',
    );
    expect(writeValue(parseValue("18446744073709551615"))).toBe("18446744073709551615");
    expect(writeValue(parseValue("-9223372036854775808"))).toBe("-9223372036854775808");
    expect(writeValue(parseValue("18446744073709551616"))).toBe("1.8446744073709552e+19");
    // release notes: core reads floats with JSON.parse, correctly rounded; serde_json's default reader gave
    // 5.948966364376248e+20 here.
    expect(writeValue(parseValue("594896636437624700000"))).toBe("5.948966364376247e+20");
    expect(writeValue(parseValue('"\\ud83d\\ude00"'))).toBe('"😀"');
    expect(writeValue(parseValue('{"__proto__":{"x":1},"a":[]}'))).toBe('{"__proto__":{"x":1},"a":[]}');
    for (const bad of [
      "",
      "01",
      "1.",
      "1e",
      "[1,]",
      '{"a":1,}',
      "{1:2}",
      '"\\ud800"',
      '"\\udc00"',
      '"a\u0001"',
      "1e400",
      "nul",
      "1 2",
      `${"[".repeat(128)}${"]".repeat(128)}`,
      "'a'",
    ]) {
      expect(() => parseValue(bad), bad).toThrow();
    }
    expect(writeValue(parseValue(`${"[".repeat(127)}${"]".repeat(127)}`))).toBe(
      `${"[".repeat(127)}${"]".repeat(127)}`,
    );
  });

  test("fields the room sets are written in key order", () => {
    const v = parseValue('{"user":{"id":"me"},"agent":{"id":"x"},"cursor":null,"9":1}');
    if (!(v instanceof Map)) {
      throw new Error("not an object");
    }
    v.delete("agent");
    v.set("agent", parseValue('{"name":"A","id":"b"}'));
    v.set("10", 2.5);
    expect(writeValue(v)).toBe('{"10":2.5,"9":1,"agent":{"id":"b","name":"A"},"cursor":null,"user":{"id":"me"}}');
  });
});
