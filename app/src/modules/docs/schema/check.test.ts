// @vitest-environment jsdom
// The PM-free attr sanitizer: attr-specs.json is schema.json's attrs, and attr-cases.json (docmodel runs it too) holds.
// Regenerate after a schema.json attr change: UPDATE_ATTR_SPECS=1 npx vitest run src/modules/docs/schema/check.test.ts
import "../editor/testing/setup";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { attrError, decodeTypes, markAttrs, nodeAttrs, TYPES } from "./check";
import { schemaJson, type AttrSpec } from "./spec";
import table from "./attr-specs.json";
import cases from "../../../../../contract/docs/schema/attr-cases.json";
import every from "../../../../../contract/docs/schema/fixtures/every-node.json";
import { EditorState } from "@tiptap/pm/state";
import { fixTables } from "@tiptap/pm/tables";
import { getSchema } from "@tiptap/core";
import { buildExtensions } from "../editor/impl/extensions";
import { tableFrame } from "../editor/tableDom";

type Case = { node?: string; mark?: string; attr: string; value: unknown; with?: Record<string, unknown>; clean: unknown; rule: "keep" | "clamp" | "lowercase" | "default"; note: string };
type Typed = { name: string; attrs: AttrSpec[] };

/** One spec as an attr-specs.json row (check.ts decodeSpec reads it back). */
function row(a: AttrSpec): string {
  const flags = `${TYPES.indexOf(a.type)}${a.nullable ? "?" : ""}${a.relative ? "r" : ""}`;
  const d = a.default === null || a.default === false ? "" : String(a.default);
  const items = [a.maxItems ?? "", a.lengthEquals ?? "", a.lowercase ? "l" : ""];
  return [a.name, flags, d, (a.values ?? a.schemes ?? []).join(" "), a.pattern ?? "", a.maxLength ?? "", a.min ?? "", a.max ?? "", ...items].join("|").replace(/\|+$/, "");
}

function build() {
  const specs: string[] = [];
  const index = (a: AttrSpec) => {
    if (!specs.includes(row(a))) specs.push(row(a));
    return specs.indexOf(row(a));
  };
  const types = (list: Typed[]) => Object.fromEntries(list.filter((t) => t.attrs.length).map((t) => [t.name, t.attrs.map(index)]));
  return { specs, nodes: types(schemaJson.nodes), marks: types(schemaJson.marks) };
}

const lines = (o: Record<string, unknown>) => Object.entries(o).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(",\n");
const render = (t: ReturnType<typeof build>) =>
  `{\n  "specs": [\n${t.specs.map((s) => `    ${JSON.stringify(s)}`).join(",\n")}\n  ],\n  "nodes": {\n${lines(t.nodes)}\n  },\n  "marks": {\n${lines(t.marks)}\n  }\n}\n`;

const NUMERIC: Partial<Record<AttrSpec["type"], (v: unknown) => boolean>> = {
  integer: Number.isInteger,
  number: Number.isFinite,
  integerArray: (v) => Array.isArray(v) && v.every(Number.isInteger),
};
const inRange = (a: AttrSpec, v: unknown) => ([] as unknown[]).concat(v).every((n) => typeof n === "number" && n >= (a.min ?? -Infinity) && n <= (a.max ?? Infinity));

/** The shared repair rule: keep a valid value, clamp a finite number of the right kind, else the default. */
function ruleOf(a: AttrSpec, value: unknown, clean: unknown): Case["rule"] {
  const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y);
  if (attrError(a, value) === null) return same(clean, value) ? "keep" : same(clean, a.default) ? "default" : ("keep?" as never);
  if (NUMERIC[a.type]?.(value) && clean !== null) return inRange(a, clean) ? "clamp" : ("clamp?" as never);
  if (a.lowercase && typeof value === "string" && clean === value.toLowerCase()) return "lowercase";
  return JSON.stringify(clean) === JSON.stringify(a.default) ? "default" : ("default?" as never);
}

/** A spec without `required`/`stripOnWrite` (write rules, not render rules), without false flags. */
const norm = (a: AttrSpec) => {
  const { required: _r, stripOnWrite: _s, nullable, relative, ...rest } = a;
  return JSON.parse(JSON.stringify({ ...rest, ...(nullable ? { nullable } : {}), ...(relative ? { relative } : {}) }));
};

describe("attr-specs.json", () => {
  it("is schema.json's attrs (UPDATE_ATTR_SPECS=1 rewrites it)", () => {
    if (process.env.UPDATE_ATTR_SPECS) writeFileSync(resolve(process.cwd(), "src/modules/docs/schema/attr-specs.json"), render(build()));
    expect(table).toEqual(build());
  });

  it("decodes to exactly each type's schema.json specs", () => {
    const check = (list: Typed[], decoded: Map<string, AttrSpec[]>) => {
      for (const t of list) expect((decoded.get(t.name) ?? []).map(norm), t.name).toEqual(t.attrs.map(norm));
    };
    check(schemaJson.nodes, decodeTypes(table.nodes));
    check(schemaJson.marks, decodeTypes(table.marks));
  });
});

describe("nodeAttrs / markAttrs", () => {
  it("keeps prosemirror-tables' colwidth meaning: 0 is a spanned column without a width, not a 1 px one", () => {
    const cell = (type: string, attrs: object) => ({ type, attrs, content: [{ type: "paragraph" }] });
    const row = (...cells: object[]) => ({ type: "tableRow", content: cells });
    const t = { type: "table", content: [row(cell("tableHeader", { colspan: 2 })), row(cell("tableCell", {}), cell("tableCell", { colwidth: [120] }))] };
    const doc = getSchema(buildExtensions()).nodeFromJSON({ type: "doc", content: [t] });
    const fixed = fixTables(EditorState.create({ doc }))!.doc;
    const header = fixed.firstChild!.firstChild!.firstChild!.attrs;
    expect(header.colwidth).toEqual([0, 120]);
    const clean = nodeAttrs("tableHeader", header);
    expect(clean.colwidth).toEqual([0, 120]);
    expect(tableFrame([clean as { colspan: number; colwidth: number[] }]).cols).toEqual([null, 120]);
  });

  it("attr-cases.json: every case (docmodel's server render runs the same file)", () => {
    expect(cases.length).toBeGreaterThan(200);
    for (const c of cases as Case[]) {
      const type = (c.node ?? c.mark)!;
      const spec = (c.node ? schemaJson.nodes : schemaJson.marks).find((t) => t.name === type);
      const a = spec?.attrs.find((x) => x.name === c.attr);
      expect(a, `${type}.${c.attr} exists`).toBeDefined();
      const out = c.node ? nodeAttrs(type, { ...c.with, [c.attr]: c.value }) : markAttrs(type, { ...c.with, [c.attr]: c.value });
      const what = `${type}.${c.attr} = ${JSON.stringify(c.value)}: ${c.note}`;
      expect(out[c.attr], what).toEqual(c.clean);
      expect(Object.keys(out), type).toEqual(spec!.attrs.map((x) => x.name));
      expect(ruleOf(a!, c.value, out[c.attr]), what).toBe(c.rule);
    }
  });

  it("repairs numbers JSON cannot carry: NaN and Infinity take the default", () => {
    expect(nodeAttrs("column", { width: Number.NaN }).width).toBeNull();
    expect(nodeAttrs("column", { width: Infinity }).width).toBeNull();
    expect(nodeAttrs("heading", { level: -Infinity }).level).toBe(1);
    expect(nodeAttrs("tableCell", { colwidth: [Infinity] }).colwidth).toBeNull();
  });

  it("keeps valid attrs as the same object and fills, drops or resets the rest", () => {
    const walk = (n: { type: string; attrs?: Record<string, unknown>; content?: unknown[]; marks?: { type: string; attrs?: unknown }[] }) => {
      const spec = schemaJson.nodes.find((t) => t.name === n.type)!;
      const full = Object.fromEntries(spec.attrs.map((a) => [a.name, n.attrs?.[a.name] ?? a.default]));
      expect(nodeAttrs(n.type, full), n.type).toBe(full);
      for (const m of n.marks ?? []) expect(markAttrs(m.type, m.attrs ?? {})).toEqual(m.attrs ?? {});
      for (const c of (n.content ?? []) as (typeof n)[]) walk(c);
    };
    walk(every as never);
    expect(nodeAttrs("paragraph", { blockId: "p1aaaaaaaa", evil: "x", __proto__: { textAlign: "left" } })).toEqual({ blockId: "p1aaaaaaaa", textAlign: null, indent: 0 });
    expect(nodeAttrs("heading", undefined)).toEqual({ blockId: null, level: 1, textAlign: null, indent: 0 });
    expect(nodeAttrs("paragraph", [1, 2])).toEqual({ blockId: null, textAlign: null, indent: 0 });
  });

  it("knows no built-in names as types", () => {
    for (const t of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(nodeAttrs(t, { a: 1 }), t).toEqual({});
      expect(markAttrs(t, { a: 1 }), t).toEqual({});
    }
  });

  it("attrError still reports null and invalid values", () => {
    const align = schemaJson.nodes.find((n) => n.name === "paragraph")!.attrs.find((a) => a.name === "textAlign")!;
    expect(attrError(align, null)).toBeNull();
    expect(attrError(align, "left; position: fixed")).toBe("textAlign: invalid enum");
    expect(attrError({ ...align, nullable: false }, undefined)).toBe("textAlign: null not allowed");
  });
});
