import { describe, expect, test } from "bun:test";

import { parseJson } from "./json.ts";
import { charCount, padEnd, padStart, render } from "./render.ts";

describe("render", () => {
  test("renders answers for people", () => {
    const long = "x".repeat(60);
    const cases: [unknown, string][] = [
      [
        { items: [{ id: 1, name: "Ann" }, { id: 22, name: null }], next_cursor: "c2" },
        "ID  NAME\n1   Ann\n22\nmore: --cursor c2",
      ],
      [{ items: [], next_cursor: null }, "(none)"],
      [["a", 2], "a\n2"],
      [{ id: 7, long_name: "multi\nline", tags: ["a"] }, 'id         7\nlong_name  multi line\ntags       ["a"]'],
      [{ n: long }, `n  ${long}`],
      [{ n: `${long}\n` }, `n  ${"x".repeat(47)}…`],
      [{ n: "y".repeat(48) }, `n  ${"y".repeat(48)}`],
      ["plain", "plain"],
      [true, "true"],
      [null, ""],
    ];
    for (const [value, expected] of cases) {
      expect(render(value, "Human")).toBe(expected);
    }
  });

  test("json output is pretty and complete", () => {
    const value = { items: [{ id: 1 }], next_cursor: null };
    expect(render(value, "Json")).toBe(
      '{\n  "items": [\n    {\n      "id": 1\n    }\n  ],\n  "next_cursor": null\n}',
    );
  });

  test("columns and fields follow key order, cells count chars", () => {
    expect(render(parseJson('[{"b":"é","a":1.0},{"a":"ü2","c":3},5]'), "Human")).toBe("A    B\n1.0  é\nü2\n");
    expect(render({ items: [{ straße: "ok" }], next_cursor: 7 }, "Human")).toBe("STRASSE\nok");
    expect(render({ zz: 1, a: { b: [] } }, "Human")).toBe('a   {"b":[]}\nzz  1');
    expect(render({ k: "trailing   " }, "Human")).toBe("k  trailing   ");
    expect(render({ k: "tab\there  " }, "Human")).toBe("k  tab here");
    expect(render({ k: null, kk: 2 }, "Human")).toBe("k\nkk  2");
    expect(render(`${"é".repeat(49)}`, "Human")).toBe("é".repeat(49));
    expect(render([`${"é".repeat(49)}`], "Human")).toBe(`${"é".repeat(47)}…`);
    expect(render(parseJson("1e17"), "Human")).toBe("1e+17");
    expect(render({}, "Human")).toBe("");
  });

  test("text helpers match Rust", () => {
    expect(charCount("a😀é")).toBe(3);
    expect(padEnd("é", 3)).toBe("é  ");
    expect(padEnd("abcd", 3)).toBe("abcd");
    expect(padStart("7", 3)).toBe("  7");
  });
});
