// One attr case row (the editor's `schema/attr-cases.json` shape) run through `repair` and `validate`.
import { readFileSync } from "node:fs";
import { type Doc, Node, docSchema, nodeFromJson, repair, validate } from "../../index.ts";
import type { Json, JsonObject } from "../../index.ts";
import * as json from "../../json.ts";
import type { AttrSpec } from "../../schema.ts";
import { z } from "zod";

const present = z.custom<Json>((x) => x !== undefined);
const ROW = z.object({
  node: z.string().nullish(),
  mark: z.string().nullish(),
  attr: z.string(),
  value: present,
  with: z.custom<JsonObject>((x) => json.asObject(x as Json) !== undefined).nullish(),
  clean: present,
  rule: z.string().nullish(),
  note: z.string().nullish(),
});

export class Row {
  node: string | undefined;
  mark: string | undefined;
  attr: string;
  value: Json;
  /** The node's other attrs for this row (`{...with, [attr]: value}`), e.g. the `colspan` a `colwidth` follows. */
  with: JsonObject | undefined;
  clean: Json;
  rule: string | undefined;
  note: string | undefined;

  constructor(init: {
    node: string | undefined;
    mark: string | undefined;
    attr: string;
    value: Json;
    with: JsonObject | undefined;
    clean: Json;
    rule: string | undefined;
    note: string | undefined;
  }) {
    this.node = init.node;
    this.mark = init.mark;
    this.attr = init.attr;
    this.value = init.value;
    this.with = init.with;
    this.clean = init.clean;
    this.rule = init.rule;
    this.note = init.note;
  }

  /** One row of the fixture. Unknown fields are ignored; `value` and `clean` are required and may be null. */
  static fromJson(v: Json): Row {
    const o = ROW.parse(v);
    return new Row({
      node: o.node ?? undefined,
      mark: o.mark ?? undefined,
      attr: o.attr,
      value: o.value,
      with: o.with ?? undefined,
      clean: o.clean,
      rule: o.rule ?? undefined,
      note: o.note ?? undefined,
    });
  }

  /** The fixture file's array of rows. */
  static listFromStr(src: string): Row[] {
    return z.array(z.custom<Json>()).parse(json.parse(src)).map((x) => Row.fromJson(x));
  }

  owner(): string {
    return this.node ?? this.mark ?? "";
  }

  spec(): AttrSpec | undefined {
    const s = docSchema();
    if (this.node !== undefined) return s.node(this.node)?.[1].attr(this.attr);
    return s.mark(this.owner())?.[1].attr(this.attr);
  }

  /** `keep` when the row says so, or (no rule) when the clean value is the value. */
  keeps(): boolean {
    return this.rule === undefined ? same(this.value, this.clean) : this.rule === "keep";
  }

  /** The expected repaired value: the row's, or the derived one for attrs that follow another. */
  expected(): Json {
    const derived = DERIVED.find(([o, a]) => o === this.owner() && a === this.attr);
    if (derived !== undefined && !this.keeps()) return derived[2];
    return json.clone(this.clean);
  }
}

/** Attrs whose repaired value is derived from another attr: an embed's provider follows its URL (`norm.fixup`). */
const DERIVED: readonly [string, string, string][] = [["embed", "provider", "youtube"]];

/** Number-aware equality (JS writes `2.0` as `2`). */
export function same(a: Json, b: Json): boolean {
  if (json.isNumber(a) && json.isNumber(b)) return json.asF64(a) === json.asF64(b);
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((p, i) => same(p, b[i] as Json));
  }
  return json.eq(a, b);
}

/** `{:?}` of an `Option<Value>`-like value, for messages. */
function debugOpt(v: Json | undefined): string {
  return v === undefined ? "None" : `Some(${json.stringify(v)})`;
}

/** Runs the row; a string says how repair or validate disagreed with it (`Err`), `undefined` is `Ok(())`. */
export function check(row: Row): string | undefined {
  const spec = row.spec();
  if (spec === undefined) return undefined;
  const [doc, path] = context(row);
  const id = stableId(doc, row, path);
  const at = (d: Doc): Json | undefined => attrAt(d, row, path, id);
  let node: Node;
  try {
    node = nodeFromJson(json.clone(doc));
  } catch {
    node = Node.default();
  }
  const repaired = at(repair(node));
  const bad = repairedOk(row, spec, repaired);
  if (bad !== undefined) return bad;
  let got: { ok: Json | undefined } | { err: string };
  try {
    got = { ok: at(validate(doc)) };
  } catch (e) {
    got = { err: String(e) };
  }
  return validatedOk(row, got);
}

/**
 * The node's block id when the row is about another attr: repair may drop the node, and a path would then name
 * its next sibling.
 */
function stableId(doc: Json, row: Row, path: readonly number[]): string | undefined {
  let n: Json | undefined = doc;
  for (const i of path) {
    const o = json.asObject(n);
    const c = o === undefined ? undefined : json.asArray(json.get(o, "content"));
    n = c?.[i];
    if (n === undefined) return undefined;
  }
  if (row.attr === "blockId") return undefined;
  const o = json.asObject(n);
  const attrs = o === undefined ? undefined : json.asObject(json.get(o, "attrs"));
  return attrs === undefined ? undefined : json.asStr(json.get(attrs, "blockId"));
}

/** A block id the row clears (`clean` null): the client then gives the block a fresh id, and repair fills one now. */
function freshId(row: Row, got: Json): boolean {
  const fresh =
    typeof got === "string" &&
    new TextEncoder().encode(got).length >= 6 &&
    new TextEncoder().encode(got).length <= 64 &&
    Array.from(got).every(idChar);
  return row.attr === "blockId" && row.clean === null && fresh && !json.eq(got, row.value);
}

function idChar(c: string): boolean {
  return /^[A-Za-z0-9_-]$/.test(c);
}

/**
 * The repaired value should match the row's expected value.
 * If an attr resets to its default and leaves the node without a required attr, repair may drop the node.
 * `NodeSpec.missingRequired` checks `required` and `requiredWithout` attrs.
 */
function repairedOk(row: Row, spec: AttrSpec, got: Json | undefined): string | undefined {
  const ok =
    got !== undefined ? same(got, row.expected()) || freshId(row, got) : same(row.clean, spec.default) && incomplete(row);
  return ok ? undefined : `repair gave ${debugOpt(got)}, row says ${json.stringify(row.expected())}`;
}

/** The row's node or mark, with the row's attr at its clean value, lacks a required attr. */
function incomplete(row: Row): boolean {
  const attrs = given(row);
  json.set(attrs, row.attr, json.clone(row.clean));
  const kind = row.node;
  if (kind === undefined) {
    return docSchema().mark(row.owner())?.[1].missingRequired(attrs) !== undefined;
  }
  const [doc, path] = context(row);
  const n = json.asObject(jsonAt(doc, path));
  const all = json.clone(json.asObject(n === undefined ? undefined : json.get(n, "attrs")) ?? {});
  for (const [k, v] of json.entries(attrs)) json.set(all, k, v);
  const found = docSchema().node(kind);
  return found !== undefined && found[1].missingRequired(all) !== undefined;
}

/** The row's rule is one of the four, and a `lowercase` row's clean value is its value lowercased. */
export function ruleOk(row: Row): boolean {
  if (row.rule === "lowercase") {
    return typeof row.value === "string" && json.eq(row.clean, row.value.replace(/[A-Z]/g, (c) => c.toLowerCase()));
  }
  return row.rule === undefined || ["keep", "clamp", "default"].includes(row.rule);
}

/** Validation preserves a kept value exactly; other values are refused, dropped, or reset to clean. */
function validatedOk(row: Row, got: { ok: Json | undefined } | { err: string }): string | undefined {
  const keeps = row.keeps();
  let ok: boolean;
  if ("ok" in got && got.ok !== undefined) ok = keeps ? same(got.ok, row.value) : same(got.ok, row.clean);
  else ok = !keeps;
  const what = keeps ? "keeps" : "refuses";
  if (ok) return undefined;
  const shown = "ok" in got ? `Ok(${debugOpt(got.ok)})` : `Err(${JSON.stringify(got.err)})`;
  return `validate gave ${shown} for a row that ${what}`;
}

/** True when the row's attr is not in this library's schema (a newer editor's attr). */
export function unknown(row: Row): boolean {
  return row.spec() === undefined;
}

/** The row's attrs: `{...with, [attr]: value}`. */
function given(row: Row): JsonObject {
  const out = json.clone(row.with ?? {});
  json.set(out, row.attr, json.clone(row.value));
  return out;
}

/**
 * The every-node fixture with the row's attrs set on the first node of its type; marks get a one-text paragraph.
 * An attr tied to a set one by `lengthEquals` and not set itself takes its default, as in the editor's bare run.
 */
function context(row: Row): [Json, number[]] {
  const kind = row.node;
  if (kind === undefined) {
    const mark: Json = { type: row.owner(), attrs: given(row) };
    const text: Json = { type: "text", text: "x", marks: [mark] };
    return [{ type: "doc", content: [{ type: "paragraph", content: [text] }] }, [0, 0]];
  }
  const doc = json.clone(fixture());
  const path = find(doc, kind) ?? [];
  const n0 = json.asObject(jsonAt(doc, path));
  const attrs = json.clone(json.asObject(n0 === undefined ? undefined : json.get(n0, "attrs")) ?? {});
  for (const name of tied(kind, given(row))) json.remove(attrs, name);
  for (const [k, v] of json.entries(given(row))) json.set(attrs, k, v);
  const n = json.asObject(jsonAt(doc, path));
  if (n !== undefined) json.set(n, "attrs", attrs);
  return [doc, path];
}

/** Attrs of node `kind` paired by `lengthEquals` with an attr in `set` and not in `set` themselves. */
function tied(kind: string, set: JsonObject): string[] {
  const specs = docSchema().node(kind)?.[1].attrs ?? [];
  const out: string[] = [];
  for (const a of specs) {
    if (a.lengthEquals === undefined) continue;
    const pair = [a.name, a.lengthEquals];
    if (!pair.some((n) => json.has(set, n))) continue;
    for (const n of pair) if (!json.has(set, n)) out.push(n);
  }
  return out;
}

/** The attr on the node (or the node's mark) with block id `id`, else at `path`, when it is still the row's type. */
function attrAt(doc: Doc, row: Row, path: readonly number[], id: string | undefined): Json | undefined {
  let n: Node | undefined;
  if (id !== undefined) {
    n = doc.findBlock(id);
  } else {
    n = doc.root();
    for (const i of path) {
      n = n.content[i];
      if (n === undefined) break;
    }
  }
  if (n === undefined) return undefined;
  if (row.node !== undefined) {
    if (n.type !== row.node) return undefined;
    const v = json.get(n.attrs, row.attr);
    return v === undefined ? undefined : json.clone(v);
  }
  const m = n.marks.find((x) => x.type === row.owner());
  const v = m === undefined ? undefined : json.get(m.attrs, row.attr);
  return v === undefined ? undefined : json.clone(v);
}

let FIXTURE: Json | undefined;

export function fixture(): Json {
  if (FIXTURE === undefined) {
    const raw = readFileSync(
      new URL("../../../../../../contract/docs/schema/fixtures/every-node.json", import.meta.url),
      "utf8",
    );
    try {
      FIXTURE = json.parse(raw);
    } catch (e) {
      throw new Error(`every-node.json: ${String(e)}`, { cause: e });
    }
  }
  return FIXTURE;
}

/** The path (content indices) of the first node of type `kind`, depth first. */
export function find(v: Json, kind: string): number[] | undefined {
  const o = json.asObject(v);
  if (o !== undefined && json.get(o, "type") === kind) return [];
  const kids = o === undefined ? undefined : json.asArray(json.get(o, "content"));
  if (kids === undefined) return undefined;
  for (let i = 0; i < kids.length; i++) {
    const p = find(kids[i] as Json, kind);
    if (p !== undefined) return [i, ...p];
  }
  return undefined;
}

function jsonAt(v: Json, path: readonly number[]): Json | undefined {
  let n: Json | undefined = v;
  for (const i of path) {
    const o = json.asObject(n);
    const c = o === undefined ? undefined : json.asArray(json.get(o, "content"));
    n = c?.[i];
    if (n === undefined) return undefined;
  }
  return n;
}

/**
 * This library's own rows cover number rules, enum and pattern mismatches, hostile probe values and lookup keys.
 * Number rules clamp finite values of the right type; other invalid values use the default.
 */
export const LOCAL = `[
 {"node":"heading","attr":"level","value":9,"clean":6,"rule":"clamp"},
 {"node":"heading","attr":"level","value":0,"clean":1,"rule":"clamp"},
 {"node":"heading","attr":"level","value":-3,"clean":1,"rule":"clamp"},
 {"node":"heading","attr":"level","value":2.5,"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":"3","clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":true,"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":null,"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":[3],"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":{"valueOf":3},"clean":1,"rule":"default"},
 {"node":"heading","attr":"level","value":4.0,"clean":4,"rule":"keep"},
 {"node":"tableCell","attr":"colspan","value":99999999,"clean":1000,"rule":"clamp"},
 {"node":"tableCell","attr":"colspan","value":18446744073709551615,"clean":1000,"rule":"clamp"},
 {"node":"tableCell","attr":"colspan","value":1.5,"clean":1,"rule":"default"},
 {"node":"tableHeader","attr":"rowspan","value":70000,"clean":65534,"rule":"clamp"},
 {"node":"tableCell","attr":"colwidth","value":[0,99999,120],"with":{"colspan":3},"clean":[0,10000,120],"rule":"clamp"},
 {"node":"tableCell","attr":"colwidth","value":[0,99999,120],"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[100,1.5],"with":{"colspan":2},"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":"100px","clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[[100]],"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[],"clean":null,"rule":"default"},
 {"node":"tableCell","attr":"colwidth","value":[120,80],"with":{"colspan":2.0},"clean":[120,80],"rule":"keep"},
 {"node":"tableCell","attr":"colwidth","value":[120,80],"with":{"colspan":"2"},"clean":null,"rule":"default"},
 {"node":"tableHeader","attr":"colwidth","value":[1e300,-1e300],"with":{"colspan":2},"clean":[10000,0],"rule":"clamp"},
 {"node":"tableHeader","attr":"colwidth","value":[null,5],"with":{"colspan":2},"clean":null,"rule":"default"},
 {"node":"tableHeader","attr":"colwidth","value":[0],"clean":[0],"rule":"keep"},
 {"node":"tableCell","attr":"colspan","value":3,"with":{"colwidth":[1,2,3]},"clean":3,"rule":"keep"},
 {"node":"image","attr":"width","value":5000,"clean":4000,"rule":"clamp"},
 {"node":"image","attr":"width","value":10,"clean":16,"rule":"clamp"},
 {"node":"image","attr":"width","value":200.5,"clean":null,"rule":"default"},
 {"node":"image","attr":"width","value":"999px;position:fixed","clean":null,"rule":"default"},
 {"node":"image","attr":"naturalWidth","value":0,"clean":1,"rule":"clamp"},
 {"node":"column","attr":"width","value":95,"clean":90,"rule":"clamp"},
 {"node":"column","attr":"width","value":5.5,"clean":10,"rule":"clamp"},
 {"node":"column","attr":"width","value":"calc(100% - 1px);position:absolute","clean":null,"rule":"default"},
 {"node":"column","attr":"width","value":"50%","clean":null,"rule":"default"},
 {"node":"orderedList","attr":"start","value":10000000,"clean":999999,"rule":"clamp"},
 {"node":"orderedList","attr":"start","value":-1,"clean":0,"rule":"clamp"},
 {"node":"toc","attr":"minLevel","value":0,"clean":1,"rule":"clamp"},
 {"node":"childPages","attr":"depth","value":9,"clean":5,"rule":"clamp"},
 {"node":"embed","attr":"height","value":99999,"clean":2000,"rule":"clamp"},
 {"node":"file","attr":"size","value":-5,"clean":0,"rule":"clamp"},
 {"node":"file","attr":"size","value":1e20,"clean":9007199254740991,"rule":"clamp"},
 {"node":"paragraph","attr":"indent","value":12,"clean":8,"rule":"clamp"},
 {"node":"paragraph","attr":"textAlign","value":"left;position:fixed;top:0","clean":null,"rule":"default"},
 {"node":"paragraph","attr":"textAlign","value":"LEFT","clean":null,"rule":"default"},
 {"node":"paragraph","attr":"textAlign","value":7,"clean":null,"rule":"default"},
 {"node":"paragraph","attr":"textAlign","value":"justify","clean":"justify","rule":"keep"},
 {"node":"panel","attr":"kind","value":"info\\" onmouseover=\\"alert(1)","clean":"info","rule":"default"},
 {"node":"codeBlock","attr":"language","value":"js\\" onload=\\"alert(1)","clean":null,"rule":"default"},
 {"node":"codeBlock","attr":"language","value":"a b","clean":null,"rule":"default"},
 {"node":"codeBlock","attr":"language","value":"abcdefghijklmnopqrstuvwxyz0123456","clean":null,"rule":"default"},
 {"node":"codeBlock","attr":"language","value":"c++","clean":"c++","rule":"keep"},
 {"node":"tableCell","attr":"background","value":"red;}x{color:red","clean":null,"rule":"default"},
 {"node":"tableCell","attr":"background","value":"red","clean":"red","rule":"keep"},
 {"node":"table","attr":"layout","value":"position:absolute","clean":"default","rule":"default"},
 {"node":"decisionItem","attr":"state","value":"maybe","clean":"decided","rule":"default"},
 {"mark":"highlight","attr":"color","value":"url(javascript:alert(1))","clean":"yellow","rule":"default"},
 {"mark":"textColor","attr":"color","value":"red;position:fixed","clean":"gray","rule":"default"},
 {"mark":"link","attr":"href","value":"javascript:alert(1)","clean":null,"rule":"default"},
 {"node":"mention","attr":"email","value":null,"with":{"id":null},"clean":null,"rule":"default"},
 {"node":"mention","attr":"email","value":"a@x.io","with":{"id":"0190A8F2-7C1D-7A3B-9C2E-0123456789AB"},"clean":"a@x.io","rule":"keep"},
 {"node":"mention","attr":"id","value":"0190A8F2-7C1D-7A3B-9C2E-0123456789AB","with":{"email":null},"clean":"0190a8f2-7c1d-7a3b-9c2e-0123456789ab","rule":"lowercase"},
 {"node":"mention","attr":"id","value":"person-ana","with":{"email":null},"clean":null,"rule":"default"}
]`;

/** `maxItems` and `lengthEquals` at their edges: `colwidth` at 1000 and 1001 items, each item clamped or one bad. */
export function itemRows(): Row[] {
  const row = (node: string, value: Json[], span: number, clean: Json, rule: string): Row =>
    new Row({
      node,
      mark: undefined,
      attr: "colwidth",
      value,
      with: { colspan: span },
      clean,
      rule,
      note: undefined,
    });
  const bad: Json[] = Array.from<Json>({ length: 1000 }).fill(10);
  bad[999] = "10";
  return [
    row("tableCell", Array.from<Json>({ length: 1000 }).fill(10_001), 1000, Array.from<Json>({ length: 1000 }).fill(10_000), "clamp"),
    row("tableHeader", Array.from<Json>({ length: 1000 }).fill(0), 1000, Array.from<Json>({ length: 1000 }).fill(0), "keep"),
    row("tableCell", Array.from<Json>({ length: 1001 }).fill(5), 1001, null, "default"),
    row("tableHeader", Array.from<Json>({ length: 999 }).fill(5), 1000, null, "default"),
    row("tableCell", bad, 1000, null, "default"),
  ];
}

/**
 * Lookup-key names as values (docs-editor's rows): plain data where the attr's rule takes them (the entity kind
 * pattern takes only `constructor`), else the default.
 */
export function lookupRows(): Row[] {
  const attrs: [string, string, Json | undefined][] = [
    ["codeBlock", "language", undefined],
    ["panel", "emoji", undefined],
    ["status", "tone", "neutral"],
    ["embed", "provider", null],
    ["panel", "kind", "info"],
    ["image", "align", "center"],
    ["orderedList", "type", null],
    ["mention", "label", undefined],
    ["entityLink", "kind", undefined],
  ];
  const keys = ["__proto__", "constructor", "toString", "hasOwnProperty"];
  const rows: Row[] = [];
  for (const key of keys) {
    for (const [node, attr, reset] of attrs) {
      const keep = reset === undefined && (node !== "entityLink" || key === "constructor");
      const clean: Json = keep ? key : (reset ?? null);
      rows.push(
        new Row({
          node,
          mark: undefined,
          attr,
          value: key,
          with: undefined,
          clean,
          rule: keep ? "keep" : "default",
          note: undefined,
        }),
      );
    }
  }
  return rows;
}

