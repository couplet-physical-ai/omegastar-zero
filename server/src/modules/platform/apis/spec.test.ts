import { describe, expect, test } from "bun:test";

import { z } from "zod";

import {
  deserializeJsonText,
  i32,
  i64Exact,
  jsonText,
  parseJson,
  serde,
  SerdeError,
  u8,
  u32,
  usizeExact,
  value as jsonValue,
} from "../../../core/index.ts";
import type { ApiSpec, Issue } from "./spec.ts";
import {
  ApiSpecBodySchema,
  apiSpecFromBody,
  byteOrder,
  classOfMeta,
  classPg,
  deserializeApiSpec,
  deserializeFieldKind,
  isFieldName,
  isSlug,
  kindSequence,
  parseApiSpec,
  rustF64,
  serializeApiSpec,
  specIssues,
  table,
  quote,
} from "./spec.ts";

/** `ok` when a spec read from JSON text as core's `parseJson` reads it is accepted, `refused` when it is not. */
function readText(text: string): "ok" | "refused" {
  return message(parseJson(text));
}

/** A spec text with one field `a` of this kind. */
function oneField(kind: string): string {
  return `{"title":"T","fields":{"a":${kind}}}`;
}

function spec(value: unknown): ApiSpec {
  return parseApiSpec(value);
}

function issues(value: unknown): Issue[] {
  return specIssues(spec(value), (to) => to === "parts");
}

function paths(value: unknown): string[] {
  return issues(value).map((i) => i.path);
}

function good(): Record<string, unknown> {
  return {
    title: "Requests",
    fields: {
      part: { type: "ref", to: "parts", required: true },
      qty: { type: "integer", min: 1, max: 100, default: 1 },
      status: { type: "enum", values: ["draft", "sent", "done"], default: "draft" },
      serial: { type: "string", sequence: { format: "PR-{n}", pad: 4 } },
      notes: { type: "text", max: 2000 },
      owner: { type: "person", default: "$actor" },
      due: { type: "date", default: "$today" },
      seen: { type: "datetime", default: "$now" },
      tags: { type: "array", items: { type: "string", max: 20 } },
    },
    search: ["notes", "status"],
    title_field: "serial",
    rules: {
      unique: [{ name: "serial", fields: ["serial"] }],
      immutable: ["part"],
      transitions: { status: { initial: ["draft"], allowed: { draft: ["sent"], sent: ["done"] } } },
    },
  };
}

function fieldPaths(field: unknown): string[] {
  return paths({ title: "T", fields: { a: field } });
}

function booleans(n: number): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) fields[`f${i}`] = { type: "boolean" };
  return fields;
}

function rulePaths(rules: unknown): string[] {
  const fields = { a: { type: "boolean" }, e: { type: "enum", values: ["x"] }, j: { type: "json" } };
  return paths({ title: "T", fields, rules });
}

/** `ok` when the spec reader accepts `value`, `refused` when it refuses it with a `SerdeError`. */
function message(value: unknown): "ok" | "refused" {
  const parsed = deserializeApiSpec(value);
  if (parsed.ok) return "ok";
  expect(parsed.error).toBeInstanceOf(SerdeError);
  return "refused";
}

describe("spec", () => {
  test("a_complete_spec_is_valid_and_round_trips", () => {
    expect(issues(good())).toEqual([]);
    const parsed = spec(good());
    const again = parseApiSpec(JSON.parse(jsonText(serializeApiSpec(parsed))));
    expect(again).toEqual(parsed);
    expect(kindSequence(parsed.fields.serial as never)?.start).toBe(1);
  });

  test("unknown_keys_are_refused", () => {
    const value = good();
    value.colour = "red";
    expect(() => parseApiSpec(value)).toThrow();
  });

  test("names_follow_their_patterns", () => {
    const slugs: [string, boolean][] = [
      ["parts", true],
      ["purchase-requests", true],
      ["a", true],
      ["a2-b", true],
      ["2a", false],
      ["Parts", false],
      ["snake_case", false],
      ["", false],
      ["abcdefghijabcdefghijabcdefghij", true],
      ["abcdefghijabcdefghijabcdefghijk", false],
    ];
    for (const [slug, ok] of slugs) expect(isSlug(slug)).toBe(ok);
    const names: [string, boolean][] = [
      ["qty", true],
      ["due_on", true],
      ["due-on", false],
      ["_x", false],
      ["x9", true],
    ];
    for (const [name, ok] of names) expect(isFieldName(name)).toBe(ok);
    expect(isFieldName("a".repeat(40))).toBe(true);
    expect(isFieldName("a".repeat(41))).toBe(false);
  });

  test("field_mistakes_are_reported_at_the_field", () => {
    const cases = [
      { type: "string", max: 0 },
      { type: "text", max: 0 },
      { type: "integer", min: 2, max: 1 },
      { type: "number", min: 2.5, max: 1 },
      { type: "enum", values: [] },
      { type: "enum", values: ["x", "x"] },
      { type: "enum", values: [""] },
      { type: "ref", to: "nope" },
      { type: "ref", to: "Parts" },
      { type: "array", items: { type: "array", items: { type: "json" } } },
      { type: "array", items: { type: "string", sequence: { format: "{n}" } } },
      { type: "array", items: { type: "ref", to: "nope" } },
      { type: "string", sequence: { format: "N" } },
      { type: "string", sequence: { format: "{n}{n}" } },
      { type: "string", sequence: { format: "{n}", pad: 19 } },
      { type: "string", sequence: { format: "{n}", start: -1 } },
    ];
    for (const field of cases) expect(fieldPaths(field)).toEqual(["fields.a"]);
    for (const field of [
      { type: "string", sequence: { format: "{n}" }, default: "x" },
      { type: "integer", default: "$now" },
      { type: "integer", max: 3, default: 4 },
    ]) {
      expect(fieldPaths(field)).toEqual(["fields.a.default"]);
    }
    expect(fieldPaths({ type: "boolean", from: "B" })).toEqual(["fields.a.from"]);
    const fine = { type: "string", sequence: { format: "N{n}", pad: 18, start: 0 } };
    expect(fieldPaths(fine)).toEqual([]);
  });

  test("spec_mistakes_name_their_path", () => {
    const a = { a: { type: "boolean" } };
    const cases: [unknown, string][] = [
      [{ title: "", fields: a }, "title"],
      [{ title: "T", fields: {} }, "fields"],
      [{ title: "T", fields: { id: { type: "boolean" } } }, "fields.id"],
      [{ title: "T", fields: { Bad: { type: "boolean" } } }, "fields.Bad"],
      [{ title: "T", fields: a, search: ["a"] }, "search[0]"],
      [{ title: "T", fields: a, title_field: "b" }, "title_field"],
    ];
    for (const [value, path] of cases) expect(paths(value)).toEqual([path]);
  });

  test("rule_mistakes_name_their_path", () => {
    const cases: [unknown, string][] = [
      [{ unique: [{ name: "Bad", fields: ["a"] }] }, "rules.unique[0].name"],
      [{ unique: [{ name: "u", fields: [] }] }, "rules.unique[0].fields"],
      [{ unique: [{ name: "u", fields: ["j"] }] }, "rules.unique[0].fields[0]"],
      [{ unique: [{ name: "u", fields: ["zz"] }] }, "rules.unique[0].fields[0]"],
      [{ immutable: ["b"] }, "rules.immutable[0]"],
      [{ transitions: { a: {} } }, "rules.transitions.a"],
      [{ transitions: { e: { initial: ["y"] } } }, "rules.transitions.e.initial"],
      [{ transitions: { e: { allowed: { x: ["y"] } } } }, "rules.transitions.e.allowed.x"],
      [{ transitions: { e: { allowed: { y: ["x"] } } } }, "rules.transitions.e.allowed.y"],
    ];
    for (const [rules, path] of cases) expect(rulePaths(rules)).toEqual([path]);
    const fine = {
      unique: [{ name: "u", fields: ["a", "e"] }],
      immutable: ["a"],
      transitions: { e: { initial: ["x"], allowed: { x: ["x"] } } },
    };
    expect(rulePaths(fine)).toEqual([]);
  });

  test("duplicate_rule_names_and_too_many_fields_are_refused", () => {
    const value = {
      title: "T",
      fields: { a: { type: "boolean" } },
      rules: {
        unique: [
          { name: "u", fields: ["a"] },
          { name: "u", fields: ["a", "a", "a", "a", "a"] },
        ],
      },
    };
    expect(paths(value)).toEqual(["rules.unique[1].name", "rules.unique[1].fields"]);
    expect(paths({ title: "T", fields: booleans(101) })).toEqual(["fields"]);
    expect(paths({ title: "t".repeat(201), fields: { a: { type: "boolean" } } })).toEqual(["title"]);
  });

  test("limits_are_inclusive", () => {
    const edge = { title: "t".repeat(200), fields: booleans(100) };
    expect(paths(edge)).toEqual([]);
    const kinds = {
      title: "T",
      fields: {
        a: { type: "integer", min: 3, max: 3 },
        b: { type: "number", min: 1.5, max: 1.5 },
        c: { type: "number", min: 1, max: 2 },
        d: { type: "enum", values: ["x".repeat(200)] },
      },
      rules: { unique: [{ name: "u", fields: ["a", "b", "c", "d"] }] },
    };
    expect(paths(kinds)).toEqual([]);
    const over = {
      title: "T",
      fields: {
        a: { type: "number", min: 2, max: 1 },
        d: { type: "enum", values: ["x".repeat(201)] },
      },
    };
    expect(paths(over)).toEqual(["fields.a", "fields.d"]);
  });

  test("meta_columns_have_classes_and_empty_rules_are_left_out", () => {
    const classes = ["id", "created_by", "updated_by", "created_at", "updated_at", "name"].map(classOfMeta);
    expect(classes).toEqual(["uuid", "uuid", "uuid", "time", "time", undefined]);
    const parsed = parseApiSpec({ title: "T", fields: { a: { type: "boolean" } } });
    expect(Object.hasOwn(serializeApiSpec(parsed) as object, "rules")).toBe(false);
  });
});

// Beyond the Rust tests: serde's reading and writing, checked against what serde_json does.
describe("serde parity", () => {
  const a = { a: { type: "boolean" } };

  test("defaults_and_options_are_filled_as_serde_does", () => {
    const parsed = parseApiSpec({ title: "T", fields: { a: { type: "string", sequence: { format: "{n}" } } }, title_field: null });
    expect(parsed).toEqual({
      title: "T",
      description: "",
      fields: { a: { type: "string", sequence: { format: "{n}", pad: 0, start: 1 }, required: false } },
      search: [],
      rules: { unique: [], immutable: [], transitions: {}, append_only: false, no_delete: false },
    });
    // Unknown keys inside a field are ignored (no deny_unknown_fields there), `default: null` is no default.
    const field = parseApiSpec({ title: "T", fields: { a: { type: "boolean", colour: 1, max: 3, default: null } } });
    expect(field.fields.a).toEqual({ type: "boolean", required: false });
  });

  test("bad_specs_are_refused", () => {
    expect(message({ title: "T", fields: a, colour: "red" })).toBe("refused");
    expect(message({ fields: a })).toBe("refused");
    expect(message({ title: 5, fields: a })).toBe("refused");
    expect(message({ title: "T", fields: { a: {} } })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "nope" } } })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "string", max: -1 } } })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "string", max: 1.5 } } })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "enum" } } })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "boolean", required: null } } })).toBe("refused");
    expect(message({ title: "T", fields: a, rules: { unique: [{ name: "u", fields: [], x: 1 }] } })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "string", sequence: { format: "{n}", pad: 256 } } } })).toBe("refused");
    expect(message({ title: "T", fields: [] })).toBe("refused");
    expect(message("x")).toBe("refused");
    expect(message({ title: 5, fields: 3 })).toBe("refused");
    expect(message({ title: "T", fields: { a: { type: "nope", title: 5 } } })).toBe("refused");
  });

  test("structs_also_read_from_sequences_and_tags_from_indexes", () => {
    expect(message(["T", "", a])).toBe("ok");
    expect(message(["T"])).toBe("refused");
    expect(message(["T", "", a, [], null, {}, 1])).toBe("refused");
    expect(parseApiSpec({ title: "T", fields: { a: { type: 4 } } }).fields.a?.type).toBe("boolean");
    expect(message({ title: "T", fields: { a: { type: 12 } } })).toBe("refused");
    expect(deserializeFieldKind({ type: 4 }).ok).toBe(false);
    expect(parseApiSpec({ title: "T", fields: { a: { type: "array", items: ["enum", ["x"]] } } }).fields.a).toEqual({
      type: "array",
      items: { type: "enum", values: ["x"] },
      required: false,
    });
    expect(message({ title: "T", fields: { a: { type: "array", items: ["boolean", 1] } } })).toBe("refused");
  });

  // These cases cover request bodies (`Json<NewApi>`), absent from the Rust tests.
  // Core's serde layer reads each body with `ApiSpecBodySchema`.
  // `apiSpecFromBody` converts the result to an `ApiSpec`.
  // Axum's `Json` behavior uses serde_json 1.0.157, `serde_path_to_error` 0.1.20, and `serde_derive` 1.0.230.
  // An input is either refused or yields the spec read from the same bytes, as serde writes it.
  test("request_bodies_read_the_spec_as_axum_does", () => {
    const NewApi = serde(z.object({ slug: z.string(), spec: ApiSpecBodySchema, note: z.string().default("") }), {
      name: "NewApi",
    });
    const cases: [string, string][] = [
      ["{\"slug\":\"a\",\"spec\":{\"fields\":{\"a\":{\"type\":\"nope\"}},\"title\":\"T\"}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"title\":5,\"type\":\"nope\"}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"string\",\"max\":-1}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"string\",\"sequence\":{\"format\":\"{n}\",\"pad\":256}}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"colour\":1,\"fields\":{}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"fields\":{\"a\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"nope\"}}}},\"title\":\"T\"}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"array\",\"items\":{\"type\":\"array\"}}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"string\",\"sequence\":[]}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"integer\",\"max\":9223372036854775808}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"string\",\"sequence\":{\"format\":\"{n}\",\"start\":-9223372036854775809}}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"integer\",\"max\":9007199254740993}}}}}}}", "{\"title\":\"T\",\"description\":\"\",\"fields\":{\"a\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"integer\",\"max\":9007199254740993}}}}}}"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"array\",\"items\":{\"type\":\"integer\",\"max\":1.0}}}}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"integer\",\"min\":1.0}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{},\"rules\":{\"unique\":[{\"name\":\"u\",\"fields\":[],\"x\":1}]}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\n  \"fields\":{\"a\":{\"type\":\"boolean\",\"required\":null}}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":{\"fields\":{}}}", "refused"],
      ["{\"slug\":\"a\",\"spec\":[\"T\",\"\",{\"a\":{\"type\":\"string\",\"sequence\":[\"{n}\",2]}}]}", "{\"title\":\"T\",\"description\":\"\",\"fields\":{\"a\":{\"type\":\"string\",\"sequence\":{\"format\":\"{n}\",\"pad\":2,\"start\":1}}}}"],
      ["{\"slug\":\"a\",\"spec\":{\"title\":\"T\",\"fields\":{\"a\":{\"type\":\"integer\",\"min\":-9223372036854775808,\"max\":9007199254740993},\"b\":{\"type\":\"string\",\"sequence\":{\"format\":\"{n}\",\"start\":9007199254740993}},\"c\":{\"type\":\"number\",\"min\":0.0,\"default\":{\"z\":1.0,\"a\":[]}},\"d\":{\"type\":4,\"title\":\"D\"}}}}", "{\"title\":\"T\",\"description\":\"\",\"fields\":{\"a\":{\"type\":\"integer\",\"min\":-9223372036854775808,\"max\":9007199254740993},\"b\":{\"type\":\"string\",\"sequence\":{\"format\":\"{n}\",\"pad\":0,\"start\":9007199254740993}},\"c\":{\"type\":\"number\",\"min\":0.0,\"default\":{\"a\":[],\"z\":1.0}},\"d\":{\"type\":\"boolean\",\"title\":\"D\"}}}"],
    ];
    for (const [body, expected] of cases) {
      let got: string;
      try {
        got = jsonText(serializeApiSpec(apiSpecFromBody(deserializeJsonText(body, NewApi, { paths: true }).spec)));
      } catch (error) {
        if (!(error instanceof SerdeError)) throw error;
        got = "refused";
      }
      expect(got).toBe(expected);
    }
  });

  // Not in the Rust tests: the value reader (`from_value`, for `_validate` and stored rows) and core's body
  // reader agree on what they refuse and on what they read.
  test("value_and_body_readers_agree", () => {
    const Spec = serde(z.object({ spec: ApiSpecBodySchema }), { name: "B" });
    const refused = [
      '{"fields":{"a":{"type":"nope"}},"title":"T"}',
      '{"fields":{"a":{"max":4294967296,"type":"string"}},"title":"T"}',
      '{"fields":{"a":{"min":1.5,"type":"integer"}},"title":"T"}',
      '{"fields":{"a":{"type":"enum"}},"title":"T"}',
      '{"fields":{},"rules":{"no_delete":1},"title":"T"}',
      '{"fields":{"a":{"sequence":[],"type":"string"}},"title":"T"}',
      '{"fields":{"a":{"max":9223372036854775808,"type":"integer"}},"title":"T"}',
      '{"fields":{"a":{"sequence":{"format":"{n}","start":-9223372036854775809},"type":"string"}},"title":"T"}',
      '{"fields":{"a":{"items":{"items":{"items":{"min":1.0,"type":"integer"},"type":"array"},"type":"array"},"type":"array"}},"title":"T"}',
      '{"fields":{}}',
      '["T"]',
    ];
    for (const text of refused) {
      expect(() => deserializeJsonText(`{"spec":${text}}`, Spec)).toThrow(SerdeError);
      expect(readText(text)).toBe("refused");
    }
    const accepted = [
      good(),
      { title: "T", fields: { a: { type: "integer", min: -1, max: 9007199254740993n } } },
      { title: "T", fields: { a: { type: "number", min: 0, default: { z: 1, a: [] } } } },
      ["T", "", { a: { type: "string", sequence: ["{n}", 2] } }],
      {
        title: "T",
        fields: {
          a: { type: "array", items: { type: "array", items: { type: "array", items: { type: "integer", max: 9007199254740993n } } } },
          b: { type: "string", sequence: { format: "{n}", start: 9223372036854775807n } },
          c: { type: "integer", min: -9223372036854775808n },
        },
      },
    ];
    for (const value of accepted) {
      const text = jsonText(value);
      const fromBody = apiSpecFromBody(deserializeJsonText(`{"spec":${text}}`, Spec).spec);
      expect(fromBody).toStrictEqual(spec(parseJson(text)));
    }
  });

  // Core's exact integer schemas for request bodies are `i64Exact`, `usizeExact`, `u32`, `u8`, and `i32`.
  // The map schema uses `Map<String, Value>`.
  // Core's serde layer reads these integer and map types as serde does.
  // Each input is refused by axum.
  test("integer_and_map_schemas_refuse_as_serde_in_bodies", () => {
    const Q = serde(
      z.object({
        b: i64Exact(),
        a: u32().nullish(),
        c: u8().nullish(),
        u: usizeExact().nullish(),
        i: i32().nullish(),
        m: z.record(z.string(), jsonValue()).nullish(),
        n: z.record(z.string(), jsonValue()).nullish(),
      }),
      { name: "Q" },
    );
    const refused: string[] = [
      "{\"b\":1.0}",
      "{\"b\":9223372036854775808}",
      "{\"b\":1,\"a\":4294967296}",
      "{\"b\":1,\"a\":-1}",
      "{\"b\":1,\"a\":\"5\"}",
      "{\"b\":1,\"c\":256}",
      "{\"b\":1,\"i\":2147483648}",
      "{\"b\":1,\"i\":-2147483649}",
      "{\"a\":1}",
      "{\"b\":null}",
      "{\"b\":true}",
      "{\"b\":-0}",
      "{\"b\":1e2}",
      "{\"b\":1,\"m\":5}",
      "{\"b\":1,\"m\":\"x\"}",
      "{\"b\":1,\"m\":true}",
      "{\"b\":1,\"m\":1.5}",
      "{\"b\":1,\"m\":{}, \"n\": -7}",
      "{\"b\":-9223372036854775809}",
      "{\"b\":1,\"u\":-1}",
      "{\"b\":1,\"u\":18446744073709551616}",
      "{\"b\":1,\"u\":1.0}",
    ];
    for (const body of refused) {
      expect(() => deserializeJsonText(body, Q, { paths: true })).toThrow(SerdeError);
    }
    const read = deserializeJsonText('{"b":-7,"a":4294967295,"m":{"z":1.0,"a":[2]}}', Q, { paths: true });
    expect(read.b).toBe(-7n);
    expect(read.a).toBe(4294967295);
    expect(jsonText(read.m)).toBe('{"a":[2],"z":1.0}');
    // Integers beyond 2^53 stay exact, up to the type's bounds, and are written back as plain integers.
    const big = deserializeJsonText('{"b":9007199254740993,"u":9007199254740993}', Q);
    expect(big.b).toBe(9007199254740993n);
    expect(big.u).toBe(9007199254740993n);
    expect(jsonText({ b: big.b, u: big.u })).toBe('{"b":9007199254740993,"u":9007199254740993}');
    for (const text of ["9223372036854775807", "-9223372036854775808"]) {
      expect(jsonText(deserializeJsonText(`{"b":${text}}`, Q).b)).toBe(text);
    }
    expect(jsonText(deserializeJsonText('{"b":1,"u":18446744073709551615}', Q).u)).toBe("18446744073709551615");
  });

  test("serialization_matches_serde_text", () => {
    const parsed = parseApiSpec({
      title: "T",
      fields: {
        b: { type: "number", min: 0, max: 1.5, default: { z: 1, a: [2.5] } },
        a: { type: "enum", values: ["y", "x"], required: true, title: "A" },
      },
      rules: { transitions: { a: { allowed: { y: ["x"], x: [] } } }, no_delete: true },
    });
    const expected =
      '{"title":"T","description":"","fields":{"a":{"type":"enum","values":["y","x"],"title":"A","required":true},' +
      '"b":{"type":"number","min":0.0,"max":1.5,"default":{"a":[2.5],"z":1}}},' +
      '"rules":{"transitions":{"a":{"allowed":{"x":[],"y":["x"]}}},"no_delete":true}}';
    expect(jsonText(serializeApiSpec(parsed))).toBe(expected);
  });

  test("floats_and_big_integers_read_as_serde_numbers", () => {
    // Specs read back from jsonb hold core's F64 for `0.0` and raw JSON for integers beyond 2^53.
    const stored = parseJson(oneField('{"type":"number","min":0.0,"max":1e+21,"default":1.0}'));
    const parsed = parseApiSpec(stored);
    expect(parsed.fields.a).toEqual({ type: "number", min: 0, max: 1e21, default: parseJson("1.0"), required: false });
    expect(jsonText(serializeApiSpec(parsed))).toBe(
      '{"title":"T","description":"","fields":{"a":{"type":"number","min":0.0,"max":1e+21,"default":1.0}}}',
    );
    expect(readText(oneField('{"type":"number","min":1,"max":18446744073709551615}'))).toBe("ok");
    // A float is never an integer, `1.0` included.
    expect(readText(oneField('{"type":"integer","min":1.0}'))).toBe("refused");
    expect(readText(oneField('{"type":"string","max":-0}'))).toBe("refused");
    expect(readText(oneField('{"type":"string","sequence":{"format":"{n}","pad":4.0}}'))).toBe("refused");
    expect(readText(oneField('{"type":"string","max":1e+21}'))).toBe("refused");
    // Integers beyond 2^53 are exact, in range or not.
    expect(readText(oneField('{"type":"integer","max":9223372036854775808}'))).toBe("refused");
    expect(readText(oneField('{"type":"string","max":9007199254740993}'))).toBe("refused");
    expect(readText(oneField('{"type":"integer","min":-9223372036854775809}'))).toBe("refused");
    expect(readText('{"title":12345678901234567890,"fields":{}}')).toBe("refused");
    expect(readText(oneField('{"type":18446744073709551615}'))).toBe("refused");
    expect(readText(oneField('{"type":1.0}'))).toBe("refused");
    const big = parseApiSpec(
      parseJson(
        oneField('{"type":"string","sequence":{"format":"{n}","start":9007199254740993}}').replace(
          '"a":',
          '"b":{"type":"integer","min":-9223372036854775808,"max":9223372036854775807},"a":',
        ),
      ),
    );
    expect(big.fields.b).toEqual({ type: "integer", min: -(2n ** 63n), max: 2n ** 63n - 1n, required: false });
    expect(specIssues(big, () => true)).toEqual([]);
    const text =
      '{"title":"T","description":"","fields":{"a":{"type":"string","sequence":{"format":"{n}","pad":0,"start":9007199254740993}},' +
      '"b":{"type":"integer","min":-9223372036854775808,"max":9223372036854775807}}}';
    expect(jsonText(serializeApiSpec(big))).toBe(text);
    expect(JSON.stringify(serializeApiSpec(big))).toBe(text);
    expect(paths(parseJson(oneField('{"type":"integer","min":9007199254740993,"max":9007199254740992}')))).toEqual([
      "fields.a",
    ]);
  });

  test("rust_formatting_helpers", () => {
    expect(rustF64(1)).toBe("1");
    expect(rustF64(1.5)).toBe("1.5");
    expect(rustF64(1e21)).toBe("1000000000000000000000");
    expect(rustF64(1e-7)).toBe("0.0000001");
    expect(rustF64(-0)).toBe("-0");
    expect(["b", "\u{10000}", "\u{ffff}", "a"].toSorted(byteOrder)).toEqual(["a", "b", "\u{ffff}", "\u{10000}"]);
    expect(table("purchase-requests")).toBe("omz.x_purchase_requests");
    expect(quote("qty")).toBe('"qty"');
    expect(classPg("num")).toBe("double precision");
  });
});
