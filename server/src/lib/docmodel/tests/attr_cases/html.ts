// Property test: arbitrary attr JSON on every fixture node and mark is repaired, then rendered.
// The output contains only `style` values and `class` tokens built from the HTML writer's tables.
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { readFileSync, readdirSync } from "node:fs";
import { HtmlOpts, Node, docSchema, nodeFromJson, repair, toHtml, validate } from "../../index.ts";
import type { Json, JsonObject } from "../../index.ts";
import * as json from "../../json.ts";
import type { AttrSpec } from "../../schema.ts";
import { compilePattern } from "../../schema.ts";
import { fixture } from "./rows.ts";

/** Every style value the writer can produce (`html/write/{blocks,code,embed,image,table,views}.ts`). */
const STYLES: readonly string[] = [
  String.raw`text-align:(left|center|right|justify)`,
  String.raw`flex:\d+(\.\d+)? 1 0%`,
  String.raw`--os-ln:\d+`,
  String.raw`(min-)?width:\d+px`,
  String.raw`height:\d+px`,
  String.raw`padding-bottom:\d+\.\d{3}%`,
  String.raw`aspect-ratio:\d+ / \d+`,
  String.raw`padding-left:\d+px`,
  String.raw`display:none`,
];

/** A Rust `regex` pattern as a JS RegExp (`compilePattern` spells out the Unicode classes), with extra flags. */
function re(p: string, flags = ""): RegExp {
  const r = compilePattern(p);
  return flags === "" ? r : new RegExp(r.source, `u${flags}`);
}

/** The Unicode word class Rust's `\b` uses. */
const WORD = String.raw`\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}`;

let ALL_STYLES: RegExp | undefined;

function styleOk(v: string): boolean {
  ALL_STYLES ??= re(`^(${STYLES.join("|")})$`);
  return ALL_STYLES.test(v);
}

let TOKENS: Set<string> | undefined;

/**
 * Class tokens in the writer's string literals (`os-*`, `is-*`, `has-*` and two editor names).
 * The literals include double-quoted, single-quoted and template strings in `html/write/*.ts`.
 */
export function literalTokens(): Set<string> {
  if (TOKENS === undefined) {
    const dir = new URL("../../html/write/", import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const src = files.map((f) => readFileSync(new URL(f, dir), "utf8")).join("");
    const token = new RegExp(
      String.raw`(?<![${WORD}])(os-[a-z0-9-]*[a-z0-9]|is-[a-z]+|has-[a-z]+|tableWrapper|ProseMirror-trailingBreak)(?![${WORD}])`,
      "gu",
    );
    const literal = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|`((?:[^`\\]|\\.)*)`/gsu;
    const seen = new Set<string>();
    for (const c of src.matchAll(literal)) {
      const l = c[1] ?? c[2] ?? c[3] ?? "";
      for (const m of l.matchAll(token)) seen.add(m[0]);
    }
    TOKENS = seen;
  }
  return TOKENS;
}

let FIXED: RegExp | undefined;

function classOk(token: string): boolean {
  FIXED ??= re("^(os-doc--(narrow|wide|full)|language-[A-Za-z0-9_+#.-]{1,32})$");
  const node = token.startsWith("node-") && docSchema().node(token.slice("node-".length)) !== undefined;
  return node || FIXED.test(token) || literalTokens().has(token);
}

/** Every `style` value and `class` token in `html` that the writer cannot produce. */
export function strays(html: string): string[] {
  const attr = new RegExp(String.raw`[\p{White_Space}](style|class)="([^"]*)"`, "gu");
  const out: string[] = [];
  for (const c of html.matchAll(attr)) {
    const name = c[1] as string;
    const value = c[2] as string;
    if (name === "style" && !styleOk(value)) out.push(`style="${value}"`);
    for (const t of value.split(" ")) {
      if (name === "class" && !classOk(t)) out.push(`class ${t}`);
    }
  }
  return out;
}

const I64_MIN = -(1n << 63n);
const I64_MAX = (1n << 63n) - 1n;

/** Hostile and odd values: CSS, markup, lookup keys, numbers of every size, wrong types. */
function hostile(): fc.Arbitrary<Json> {
  const words = [
    "left;position:fixed",
    "url(javascript:alert(1))",
    '" onload="alert(1)',
    "red;}x{",
    "calc(100% - 1px)",
    "__proto__",
    "constructor",
    "expression(alert(1))",
    "50%",
    "rust",
    "center",
    "info",
    "a\u0000b",
    "",
  ];
  const printable = fc
    .array(fc.integer({ min: 0x20, max: 0x7e }), { maxLength: 24 })
    .map((cs) => String.fromCharCode(...cs));
  const scalar: fc.Arbitrary<Json> = fc.oneof(
    fc.constantFrom(...words),
    printable,
    fc.bigInt({ min: I64_MIN, max: I64_MAX }).map((b) => Number(b)),
    fc
      .double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true, maxExcluded: true })
      .map((f) => json.fromF64(f) ?? null),
    fc.constantFrom<Json>(0, 1, -1, new json.JsonFloat(1e300), 2 ** 64, 2.5),
    fc.boolean(),
    fc.constant(null),
  );
  // `prop_recursive(2, 8, 4, …)`: up to two levels of arrays (0..4 items) or `{"x": …}` around the scalars.
  const level = (inner: fc.Arbitrary<Json>): fc.Arbitrary<Json> =>
    fc.oneof(
      scalar,
      fc.array(inner, { maxLength: 3 }).map((a): Json => a),
      inner.map((v): Json => ({ x: v })),
    );
  return level(level(scalar));
}

/** The attr slots of the fixture in depth-first order: (node or mark name, attr name) per node and mark. */
const names = (attrs: readonly AttrSpec[]): string[] => attrs.map((a) => a.name);

function slots(v: Json, out: string[]): void {
  const s = docSchema();
  const o = json.asObject(v) ?? {};
  out.push(...names(s.node(json.asStr(json.get(o, "type")) ?? "")?.[1].attrs ?? []));
  for (const m of json.asArray(json.get(o, "marks")) ?? []) {
    const mo = json.asObject(m) ?? {};
    out.push(...names(s.mark(json.asStr(json.get(mo, "type")) ?? "")?.[1].attrs ?? []));
  }
  for (const c of json.asArray(json.get(o, "content")) ?? []) slots(c, out);
}

function plant(v: Json, values: Iterator<[string, Json | undefined]>): void {
  const s = docSchema();
  const o = json.asObject(v);
  if (o === undefined) return;
  const take = (n: number): [string, Json | undefined][] => {
    const out: [string, Json | undefined][] = [];
    for (let i = 0; i < n; i++) {
      const r = values.next();
      if (r.done === true) break;
      out.push(r.value);
    }
    return out;
  };
  const n = s.node(json.asStr(json.get(o, "type")) ?? "")?.[1].attrs.length ?? 0;
  set(o, take(n));
  for (const m of json.asArray(json.get(o, "marks")) ?? []) {
    const mo = json.asObject(m);
    if (mo === undefined) continue;
    const k = s.mark(json.asStr(json.get(mo, "type")) ?? "")?.[1].attrs.length ?? 0;
    set(mo, take(k));
  }
  for (const c of json.asArray(json.get(o, "content")) ?? []) plant(c, values);
}

/** `v["attrs"][name] = value` (serde_json's `IndexMut` makes a null `attrs` an object). */
function set(v: JsonObject, values: [string, Json | undefined][]): void {
  for (const [name, value] of values) {
    if (value === undefined) continue;
    let attrs = json.get(v, "attrs");
    if (attrs === undefined || attrs === null) {
      attrs = {};
      json.set(v, "attrs", attrs);
    }
    const a = json.asObject(attrs);
    if (a === undefined) throw new Error(`cannot access key ${JSON.stringify(name)} in JSON ${json.kindOf(attrs)}`);
    json.set(a, name, value);
  }
}

function cases(): number {
  const v = process.env.DOCMODEL_CASES;
  const n = v === undefined || !/^\+?[0-9]+$/.test(v) ? undefined : Number(v);
  return n !== undefined && n <= 0xffffffff ? n : 256;
}

export function tests(): void {
  test(
    "hostile_attrs_never_reach_style_or_class",
    async () => {
      const found: string[] = [];
      slots(fixture(), found);
      const pick = fc.oneof(
        { weight: 6, arbitrary: hostile().map((v): Json | undefined => v) },
        { weight: 4, arbitrary: fc.constant<Json | undefined>(undefined) },
      );
      await fc.assert(
        fc.property(fc.array(pick, { minLength: found.length, maxLength: found.length }), (picks) => {
          const doc = json.clone(fixture());
          plant(
            doc,
            found.map((n, i): [string, Json | undefined] => [n, picks[i]]).values(),
          );
          let node: Node;
          try {
            node = nodeFromJson(doc);
          } catch {
            node = Node.default();
          }
          const repaired = repair(node);
          let valid = false;
          try {
            valid = validate(repaired.toJson()).eq(repaired);
          } catch {
            valid = false;
          }
          expect(valid, "repair left an invalid doc").toBe(true);
          for (const opts of [HtmlOpts.default(), { ...HtmlOpts.default(), anchors: true, standalone: true }]) {
            const html = toHtml(repaired, opts);
            const bad = strays(html);
            expect(bad, JSON.stringify(bad)).toEqual([]);
            expect(html.includes("\u0000"), "U+0000 in the HTML").toBe(false);
          }
        }),
        { numRuns: cases() },
      );
    },
    600_000,
  );

  test("the_writer_vocabulary_is_closed", () => {
    const t = literalTokens();
    expect(t.has("os-code") && t.has("is-wrap"), JSON.stringify([...t])).toBe(true);
    expect(!classOk("evil") && !classOk('language-a"b') && classOk("node-paragraph") && !classOk("node-x")).toBe(true);
    expect(!styleOk("text-align:left;position:fixed") && !styleOk("width:1px;background:url(x)")).toBe(true);
    const probe = `<p style="text-align:center"><b class="os-panel x"></b><i style="position:fixed"></i></p>`;
    expect(strays(probe)).toEqual(["class x", 'style="position:fixed"']);
  });
}
