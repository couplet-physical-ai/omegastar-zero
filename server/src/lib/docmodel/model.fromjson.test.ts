// Check deserializer parity with serde (`serde_json::from_value::<T>`).
// Check `blockChangeToJson` against `serde_json::to_value(&BlockChange)` too.
// `model.fromjson.fixture.json` stores every audited input with the Rust harness output.
// Each output is `OK <serde_json::to_string(&t)>` or `ERR <Display of the error>`.
// The harness runs the original types. Each case must accept the same value or refuse with `DeError`.
// Rust's error text is informational only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { jsonText } from "../../core/index.ts";
import { blockChangeToJson } from "./diff.ts";
import {
  Applied,
  BlockOp,
  DeError,
  diff,
  headingFromJson,
  json,
  markFromJson,
  nodeFromJson,
  refsFromJson,
  validate,
} from "./index.ts";
import type { Json, JsonObject } from "./index.ts";

interface Case {
  kind: string;
  input: Json;
  expect: string;
}

const fixture = json.parse(readFileSync(new URL("./model.fromjson.fixture.json", import.meta.url), "utf8")) as JsonObject;
const cases = json.get(fixture, "cases") as unknown as Case[];
const diffCase = json.get(fixture, "diff") as JsonObject;

const READERS: Record<string, (v: Json) => unknown> = {
  node: nodeFromJson,
  mark: markFromJson,
  blockop: (v) => BlockOp.toJson(BlockOp.fromJson(v)),
  applied: (v) => Applied.fromJson(v),
  heading: headingFromJson,
  refs: refsFromJson,
};

/** `OK <value as serde_json writes it>`, or `ERR` for a refusal (always a `DeError`). */
function outcome(kind: string, input: Json): string {
  const read = READERS[kind];
  if (read === undefined) throw new Error(`no reader for ${kind}`);
  try {
    return `OK ${jsonText(read(input))}`;
  } catch (e) {
    expect(e).toBeInstanceOf(DeError);
    return "ERR";
  }
}

/** Whether `input` uses serde's struct-as-array (sequence) form anywhere, for a node at any depth too. */
function arrayForm(kind: string, input: Json): boolean {
  if (Array.isArray(input)) return true;
  if (kind !== "node" || !json.isObject(input)) return false;
  const content = json.get(input, "content");
  const marks = json.get(input, "marks");
  return (
    (Array.isArray(content) && content.some((c) => arrayForm("node", c))) ||
    (Array.isArray(marks) && marks.some((m) => Array.isArray(m)))
  );
}

/** What the TS reader answers for a fixture case: Rust's value when Rust read it, else a refusal. */
function expected(c: Case): string {
  if (!c.expect.startsWith("OK ")) return "ERR";
  // Serde reads struct-as-array input by position.
  // `BlockOp.fromJson` does too; the other readers refuse that form.
  if (c.kind !== "blockop" && arrayForm(c.kind, c.input)) return "ERR";
  return c.expect;
}

describe("from_value parity", () => {
  test("fixture holds every audited kind", () => {
    const kinds = new Set(cases.map((c) => c.kind));
    expect([...kinds].toSorted()).toEqual(["applied", "blockop", "heading", "mark", "node", "refs"]);
    expect(cases.length).toBe(176);
    // 15 fixture inputs use struct-as-array form, which serde reads by position.
    // 4 are block ops, which `BlockOp.fromJson` reads by position too.
    const arrays = cases.filter((c) => c.expect.startsWith("OK ") && arrayForm(c.kind, c.input));
    expect(arrays.length).toBe(15);
    expect(arrays.filter((c) => c.kind === "blockop").length).toBe(4);
  });

  for (const [i, c] of cases.entries()) {
    test(`${c.kind} #${i}: ${jsonText(c.input)}`, () => {
      expect(outcome(c.kind, json.clone(c.input))).toBe(expected(c));
    });
  }

  test("a bad field is refused whatever the object's own key order", () => {
    expect(outcome("node", { type: 5, attrs: 5 })).toBe("ERR");
    expect(outcome("mark", { type: 1, attrs: 5 })).toBe("ERR");
    expect(outcome("node", { type: "p", text: 5, content: [{ attrs: 1 }] })).toBe("ERR");
    expect(outcome("heading", { text: 5, level: 1, blockId: true })).toBe("ERR");
    expect(outcome("refs", { pageIds: [], links: [1] })).toBe("ERR");
    expect(outcome("applied", { block_ids: [1] })).toBe("ERR");
  });

  test("a number is never a map (boxed float, exact big integer)", () => {
    expect(outcome("node", { type: "p", attrs: json.parse("2.0") })).toBe("ERR");
    expect(outcome("node", { type: "p", attrs: json.parse("123456789012345678901234") })).toBe("ERR");
    expect(outcome("mark", { type: "b", attrs: json.parse("123456789012345678901234") })).toBe("ERR");
    expect(outcome("blockop", { op: "set_attrs", block_id: "x", attrs: json.parse("123456789012345678901234") })).toBe(
      "ERR",
    );
  });

  test("usize and u8 read exact integers only", () => {
    expect(outcome("applied", { applied: json.parse("9007199254740993"), block_ids: [] })).toBe(
      "OK {\"applied\":9007199254740992,\"block_ids\":[]}",
    );
    expect(outcome("applied", { applied: json.parse("18446744073709551616"), block_ids: [] })).toBe("ERR");
    expect(outcome("heading", { level: json.parse("123456789012345678901234"), text: "x" })).toBe("ERR");
  });

  test("an unknown `__proto__` key is refused by BlockOp and kept in attrs", () => {
    expect(outcome("blockop", json.parse('{"op":"delete","block_id":"x","__proto__":1}'))).toBe("ERR");
    expect(outcome("blockop", json.parse('{"op":"set_attrs","block_id":"x","attrs":{"__proto__":1}}'))).toBe(
      'OK {"op":"set_attrs","block_id":"x","attrs":{"__proto__":1}}',
    );
  });

  test("the read node owns its attrs (a deep copy)", () => {
    const attrs: JsonObject = { m: { y: 1 } };
    const node = nodeFromJson({ type: "p", attrs });
    (attrs.m as JsonObject).y = 2;
    expect(jsonText(node)).toBe('{"type":"p","attrs":{"m":{"y":1}}}');
    const opAttrs: JsonObject = { m: { y: 1 } };
    const op = BlockOp.fromJson({ op: "set_attrs", block_id: "x", attrs: opAttrs });
    (opAttrs.m as JsonObject).y = 2;
    expect(jsonText(BlockOp.toJson(op))).toBe('{"op":"set_attrs","block_id":"x","attrs":{"m":{"y":1}}}');
  });
});

describe("blockChangeToJson", () => {
  test("is serde_json::to_value(&BlockChange): every key sorted at every level", () => {
    const a = validate(json.get(diffCase, "a") as Json);
    const b = validate(json.get(diffCase, "b") as Json);
    const changes = diff(a, b);
    expect(jsonText(changes.map(blockChangeToJson))).toBe(json.get(diffCase, "value") as string);
    // Written straight to text, serde keeps the struct's field order: the BlockChange itself.
    expect(jsonText(changes)).toBe(json.get(diffCase, "text") as string);
  });
});
