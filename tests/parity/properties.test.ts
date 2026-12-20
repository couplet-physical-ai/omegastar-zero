// Named added properties in a JSON stdout (golden/added-0.3.0.json, key "cli", sub-key "properties").
// The checker puts each named property with its pinned value into the golden JSON, then compares byte for byte.

import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse as parseLossless } from "lossless-json";

import { compareStreams, withNamedProperties } from "./lib/cli.ts";
import { caseKind, NO_CLI_ADDITIONS, parseCliAdded, type AddedProperties, type CliAdded } from "./lib/clisurface.ts";
import { insertProperties, prettyJson, propertyPointer } from "./lib/properties.ts";

// Reading every golden file takes a while on a busy machine.
setDefaultTimeout(60_000);

const GOLDEN = join(import.meta.dir, "golden");
const CLI = join(GOLDEN, "cli");
const NAMED = parseCliAdded((JSON.parse(readFileSync(join(GOLDEN, "added-0.3.0.json"), "utf8")) as { cli: unknown }).cli);
const goldenOut = (id: string) => readFileSync(join(CLI, `${id}.out`), "utf8");

/** Every golden stdout that is a JSON object or array. */
function jsonGoldens(): [string, string][] {
  const out: [string, string][] = [];
  for (const f of readdirSync(CLI).filter((n) => n.endsWith(".out")).toSorted()) {
    const text = readFileSync(join(CLI, f), "utf8");
    if (!/^[[{]/.test(text)) continue;
    try {
      parseLossless(text);
    } catch {
      continue;
    }
    out.push([f, text]);
  }
  return out;
}

describe("the serializer prints every JSON stdout golden back byte for byte", () => {
  test("each golden/cli/*.out that is JSON round-trips through parse and prettyJson", () => {
    const all = jsonGoldens();
    // The four v0.2.5 JSON answers and the three recorded with the fixtures.
    expect(all.map(([f]) => f)).toEqual([
      "live-call--api-modules-json.out",
      "live-call--docs-page-get-json.out",
      "live-call--keys-list-json.out",
      "live-call--modules-list-json.out",
      "live-call--people-list-json.out",
      "live-call--tasks-list-json.out",
      "live-call--x-list-json.out",
    ]);
    for (const [f, text] of all) expect([f, prettyJson(parseLossless(text))]).toEqual([f, text]);
  });

  test("serde_json's pretty form: number text kept (1.0, big integers, exponents), empty [] and {}, escapes", () => {
    const text = '{\n  "a": 1.0,\n  "b": 12345678901234567890,\n  "c": -0.5e-7,\n  "d": [],\n  "e": {},\n  "f": [\n    [],\n    {\n      "g": null\n    }\n  ],\n  "h": "tab\\t quote\\" slash\\\\ nl\\n \\u0001 é"\n}\n';
    expect(prettyJson(parseLossless(text))).toBe(text);
    expect(prettyJson([])).toBe("[]\n");
  });
});

/** A small answer with a list, numbers written as text, and a null. */
const small = () => parseLossless('{"items":[{"a":1,"m":2.0,"z":3},{"b":1}],"next_cursor":null}');

describe("insertProperties", () => {

  test("each named key at its sorted place in every element `*` selects; numbers keep their text", () => {
    const out = insertProperties(small(), "/items/*", { n: true, A: [], zz: { x: 1 } });
    expect(JSON.stringify(parseLossless(prettyJson(out)), (_k, v: unknown) => (typeof v === "object" && v !== null && "isLosslessNumber" in v ? String(v) : v))).toBe(
      '{"items":[{"A":[],"a":"1","m":"2.0","n":true,"z":"3","zz":{"x":"1"}},{"A":[],"b":"1","n":true,"zz":{"x":"1"}}],"next_cursor":null}',
    );
    expect(prettyJson(out)).toContain('"m": 2.0,');
  });

  test("code-point order: assignee_id before assignee_ids, X before _ before z", () => {
    const out = insertProperties(parseLossless('{"assigneeX":1,"assignee_id":"x","assignee_z":2}'), "", { assignee_ids: [] }) as Record<string, unknown>;
    expect(Object.keys(out)).toEqual(["assigneeX", "assignee_id", "assignee_ids", "assignee_z"]);
  });

  test("the whole answer (\"\"), an array index, a key with ~ and /", () => {
    expect(Object.keys(insertProperties(small(), "", { labels: [] }) as object)).toEqual(["items", "labels", "next_cursor"]);
    const one = insertProperties(small(), "/items/1", { c: 1 }) as { items: object[] };
    expect(one.items.map((i) => Object.keys(i))).toEqual([["a", "m", "z"], ["b", "c"]]);
    expect(Object.keys((insertProperties({ "a/b": { "c~d": {} } }, "/a~1b/c~0d", { e: 1 }) as Record<string, Record<string, object>>)["a/b"]?.["c~d"] ?? {})).toEqual(["e"]);
  });

  test("the input is left as it was", () => {
    const d = small();
    const before = prettyJson(d);
    insertProperties(d, "/items/*", { n: 1 });
    expect(prettyJson(d)).toBe(before);
  });

  const errors: [string, string, Record<string, unknown>, string][] = [
    ["a named key the golden object already has", "/items/*", { a: 9 }, "/items/0 already has a: name only properties v0.2.5 lacks"],
    ["a pointer to nothing", "/nope/*", { n: 1 }, "/nope does not exist"],
    ["an index past the end", "/items/5", { n: 1 }, "/items/5 does not exist"],
    ["* on an object", "/*", { n: 1 }, "the document is not an array (for *)"],
    ["a pointer to a value that is no object", "/next_cursor", { n: 1 }, "/next_cursor is not an object"],
    ["no JSON pointer", "items", { n: 1 }, '"items" is not a JSON pointer'],
  ];
  for (const [what, at, values, message] of errors) {
    test(`an error: ${what}`, () => {
      expect(() => insertProperties(small(), at, values)).toThrow(message);
    });
  }

  test("an error: * over an empty array selects no object", () => {
    expect(() => insertProperties(parseLossless('{"items":[]}'), "/items/*", { n: 1 })).toThrow("/items/* selects no object");
    expect(propertyPointer("/items/*")).toEqual(["items", "*"]);
  });
});

const entry = (over: Partial<AddedProperties>): AddedProperties => ({ cases: ["x"], at: "/items/*", values: { n: 1 }, reason: "", ref: "", ...over });

describe("withNamedProperties", () => {

  test("a golden that does not print back the same is refused, as is one that is no JSON", () => {
    expect(() => withNamedProperties('{"items":[{"a":1}]}\n', [entry({})])).toThrow("does not print back byte for byte");
    expect(() => withNamedProperties("ID  NAME\n", [entry({})])).toThrow("not JSON");
  });

  test("several entries apply in order", () => {
    const golden = '{\n  "items": [\n    {\n      "a": 1\n    }\n  ]\n}\n';
    expect(withNamedProperties(golden, [entry({}), entry({ at: "", values: { z: [] } })])).toBe('{\n  "items": [\n    {\n      "a": 1,\n      "n": 1\n    }\n  ],\n  "z": []\n}\n');
  });
});

describe("parseCliAdded: properties", () => {
  const p = { cases: ["c"], at: "", values: { a: 1 }, reason: "r", ref: "x" };
  test("a well-formed entry parses; an absent key is no entries", () => {
    expect(parseCliAdded({ properties: [p] }).properties).toEqual([p]);
    expect(parseCliAdded({}).properties).toEqual([]);
  });
  const bad: [string, object][] = [
    ["no cases", { ...p, cases: [] }],
    ["a case that is no string", { ...p, cases: [1] }],
    ["no at", { ...p, at: undefined }],
    ["an at that is no pointer", { ...p, at: "items" }],
    ["no values", { ...p, values: {} }],
    ["values that are no object", { ...p, values: [1] }],
    ["no reason", { ...p, reason: undefined }],
    ["no ref", { ...p, ref: undefined }],
  ];
  for (const [what, broken] of bad) {
    test(`a broken entry fails: ${what}`, () => {
      expect(() => parseCliAdded({ properties: [broken] })).toThrow("properties");
    });
  }
});

// The three recorded JSON cases against the real file: only the named properties with their values pass.
function judge(id: string, args: string[], actual: string, added: CliAdded = NAMED) {
  const infos: string[] = [];
  const findings = compareStreams({ id, args }, caseKind({ id, args, exit: 0 }), { stdout: goldenOut(id), stderr: "" }, { stdout: actual, stderr: "" }, [id], false, added, infos);
  return { errors: findings.filter((f) => f.severity === "error").map((f) => `${f.field}: ${f.message ?? ""}`), all: findings.map((f) => `${f.severity} ${f.field}`), infos };
}

type Obj = Record<string, unknown>;
/** The v0.2.5 golden as the v0.3.0 server prints it: `edit` changes the parsed answer, keys come out sorted. */
function answer(id: string, edit: (parsed: Obj) => void): string {
  const parsed = parseLossless(goldenOut(id)) as Obj;
  edit(parsed);
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (typeof v === "object" && v !== null && v.constructor === Object) return Object.fromEntries(Object.keys(v).toSorted().map((k) => [k, sort((v as Obj)[k])]));
    return v;
  };
  return prettyJson(sort(parsed));
}
const items = (parsed: Obj) => parsed.items as Obj[];
const KEYS = ["--json", "keys", "list"];
const TASKS = ["--json", "tasks", "list", "PAR"];
const PAGE = ["--json", "docs", "page", "get", "<fixture:page_id>", "--format", "markdown", "--visit", "false"];
const key030 = (edit: (item: Obj) => void = () => {}) =>
  answer("live-call--keys-list-json", (d) => {
    for (const i of items(d)) Object.assign(i, { follows_owner: false, cannot_reach: [], current: true });
    for (const i of items(d)) edit(i);
  });
const task030 = (edit: (item: Obj) => void = () => {}) =>
  answer("live-call--tasks-list-json", (d) => {
    for (const i of items(d)) Object.assign(i, { assignee_ids: ["<fixture:person_id>"] });
    for (const i of items(d)) edit(i);
  });
const page030 = (edit: (doc: Obj) => void = () => {}) =>
  answer("live-call--docs-page-get-json", (d) => {
    Object.assign(d, { labels: [] });
    edit(d);
  });
const DIFFERS = ["stdout: differs after normalization"];

describe("named properties against the recorded v0.2.5 goldens", () => {
  test("the real file names keys, tasks and the docs page for the JSON cases only", () => {
    expect(NAMED.properties.map((p) => [p.cases, p.at, p.values, p.ref])).toEqual([
      [["live-call--keys-list-json"], "/items/*", { cannot_reach: [], current: true, follows_owner: false }, "v030/key-hint"],
      [["live-call--tasks-list-json"], "/items/*", { assignee_ids: ["<fixture:person_id>"] }, "v032/tasks-assignees"],
      [["live-call--docs-page-get-json"], "", { labels: [] }, "v032 docs labels"],
    ]);
    for (const p of NAMED.properties) expect(p.reason).not.toBe("");
  });

  test("the v0.3.0 answers match, each with a note", () => {
    for (const [id, args, actual, note] of [
      ["live-call--keys-list-json", KEYS, key030(), "properties cannot_reach, current, follows_owner in /items/* (v030/key-hint)"],
      ["live-call--tasks-list-json", TASKS, task030(), "properties assignee_ids in /items/* (v032/tasks-assignees)"],
      ["live-call--docs-page-get-json", PAGE, page030(), "properties labels (v032 docs labels)"],
    ] as const) {
      const r = judge(id, [...args], actual);
      expect(r.all).toEqual([]);
      expect(r.infos).toEqual([`${id}: added since v0.2.5: ${note}`]);
    }
  });

  test("the human cases have no entry: they must stay v0.2.5's bytes", () => {
    for (const [id, args] of [
      ["live-call--keys-list", ["keys", "list"]],
      ["live-call--tasks-list", ["tasks", "list", "PAR"]],
      ["live-call--docs-page-get", ["docs", "page", "get", "<fixture:page_id>", "--format", "markdown", "--visit", "false"]],
    ] as const) {
      expect(NAMED.properties.some((p) => p.cases.includes(id))).toBe(false);
      const golden = goldenOut(id);
      expect(judge(id, [...args], golden).all).toEqual([]);
      // A v0.3.0 table with the added column would fail.
      expect(judge(id, [...args], golden.replace(/\n/, "  CURRENT\n")).errors).toEqual(DIFFERS);
    }
  });

  const negatives: [string, string, string[], string][] = [
    ["keys: the v0.2.5 answer (named properties missing)", "live-call--keys-list-json", KEYS, goldenOut("live-call--keys-list-json")],
    ["keys: one named property missing", "live-call--keys-list-json", KEYS, key030((i) => delete i.current)],
    ["keys: current false", "live-call--keys-list-json", KEYS, key030((i) => (i.current = false))],
    ["keys: follows_owner true", "live-call--keys-list-json", KEYS, key030((i) => (i.follows_owner = true))],
    ["keys: cannot_reach not empty", "live-call--keys-list-json", KEYS, key030((i) => (i.cannot_reach = ["drive"]))],
    ["keys: an unnamed extra property", "live-call--keys-list-json", KEYS, key030((i) => (i.owner_id = null))],
    ["keys: a v0.2.5 property changed", "live-call--keys-list-json", KEYS, key030((i) => (i.scopes = ["read"]))],
    ["keys: the property on the list, not on the item", "live-call--keys-list-json", KEYS, answer("live-call--keys-list-json", (d) => Object.assign(d, { current: true, follows_owner: false, cannot_reach: [] }))],
    ["tasks: the v0.2.5 answer", "live-call--tasks-list-json", TASKS, goldenOut("live-call--tasks-list-json")],
    ["tasks: no assignee", "live-call--tasks-list-json", TASKS, task030((i) => (i.assignee_ids = []))],
    ["tasks: another person", "live-call--tasks-list-json", TASKS, task030((i) => (i.assignee_ids = ["<uuid>"]))],
    ["tasks: two assignees", "live-call--tasks-list-json", TASKS, task030((i) => (i.assignee_ids = ["<fixture:person_id>", "<uuid>"]))],
    ["tasks: assignee_id dropped for assignee_ids", "live-call--tasks-list-json", TASKS, task030((i) => delete i.assignee_id)],
    ["page: the v0.2.5 answer", "live-call--docs-page-get-json", PAGE, goldenOut("live-call--docs-page-get-json")],
    ["page: a label", "live-call--docs-page-get-json", PAGE, page030((d) => (d.labels = ["x"]))],
    ["page: labels inside the space", "live-call--docs-page-get-json", PAGE, answer("live-call--docs-page-get-json", (d) => Object.assign(d.space as Obj, { labels: [] }))],
    ["page: an unnamed extra property", "live-call--docs-page-get-json", PAGE, page030((d) => (d.group = null))],
    ["page: compact JSON", "live-call--docs-page-get-json", PAGE, `${JSON.stringify(parseLossless(page030()))}\n`],
    ["page: keys not sorted", "live-call--docs-page-get-json", PAGE, page030().replace('  "labels": [],\n', "").replace(/\n}\n$/, ',\n  "labels": []\n}\n')],
  ];
  for (const [what, id, args, actual] of negatives) {
    test(`must fail: ${what}`, () => {
      expect(judge(id, args, actual).errors).toEqual(DIFFERS);
    });
  }

  test("must fail: the properties named for another case, or none at all", () => {
    const elsewhere = parseCliAdded({ properties: NAMED.properties.map((p) => ({ ...p, cases: ["live-call--people-list-json"] })) });
    expect(judge("live-call--keys-list-json", KEYS, key030(), elsewhere).errors).toEqual(DIFFERS);
    expect(judge("live-call--keys-list-json", KEYS, key030(), NO_CLI_ADDITIONS).errors).toEqual(DIFFERS);
  });

  test("must fail: an entry that cannot be placed is an error of its own", () => {
    const existing = parseCliAdded({ properties: [{ ...NAMED.properties[0], values: { name: "setup" } }] });
    expect(judge("live-call--keys-list-json", KEYS, key030(), existing).errors[0]).toBe("stdout: named properties cannot be placed: /items/0 already has name: name only properties v0.2.5 lacks");
    const human = parseCliAdded({ properties: [{ ...NAMED.properties[0], cases: ["live-call--keys-list"] }] });
    expect(judge("live-call--keys-list", ["keys", "list"], goldenOut("live-call--keys-list"), human).errors[0]).toBe("stdout: named properties cannot be placed: the golden stdout is not JSON");
  });
});
