// The shared span vector in `contract/docs/schema` is used by the editor and docs server.
// Its `model_reads` values come from Yjs reads and are checked against the editor's `attr-cases.json` rule.
import { describe, expect, test } from "bun:test";
import * as encoding from "lib0/encoding";
import { readFileSync } from "node:fs";
import * as Y from "yjs";
import { FRAGMENT, HtmlOpts, readFull, readY, toHtml, validate, writeY } from "../index.ts";
import * as json from "../json.ts";
import type { Json, JsonObject } from "../json.ts";
import { parseF64 } from "../rs.ts";

const contract = (p: string): string =>
  readFileSync(new URL(`../../../../../contract/docs/schema/${p}`, import.meta.url), "utf8");
const FIXTURE = contract("fixtures/table_spans.json");
const ATTR_CASES = contract("attr-cases.json");
const MARK = "@@SPAN@@";

function float(v: Json | undefined): number {
  const f = json.asF64(v);
  if (f !== undefined) return f;
  const s = json.asStr(v);
  return (s === undefined ? undefined : parseF64(s)) ?? Number.NaN;
}

/** yrs `Any`, as `any()` built it from a JSON value. */
type Any =
  | { kind: "Null" }
  | { kind: "Bool"; value: boolean }
  | { kind: "Int"; value: number }
  | { kind: "Float"; value: number }
  | { kind: "String"; value: string }
  | { kind: "Array"; items: Any[] }
  | { kind: "Map"; entries: [string, Any][] }
  | { kind: "Buffer"; bytes: Uint8Array };

function any(v: Json): Any {
  if (v === null) return { kind: "Null" };
  if (typeof v === "boolean") return { kind: "Bool", value: v };
  if (json.isNumber(v)) {
    const i = json.asI64(v);
    return i !== undefined ? { kind: "Int", value: i } : { kind: "Float", value: float(v) };
  }
  if (typeof v === "string") return { kind: "String", value: v };
  if (Array.isArray(v)) return { kind: "Array", items: v.map(any) };
  return { kind: "Map", entries: json.entries(v as JsonObject).map(([k, x]) => [k, any(x)]) };
}

/** yrs `Any::encode` (lib0-compatible). */
function encodeAny(e: encoding.Encoder, a: Any): void {
  switch (a.kind) {
    case "Null":
      encoding.writeUint8(e, 126);
      return;
    case "Bool":
      encoding.writeUint8(e, a.value ? 120 : 121);
      return;
    case "String":
      encoding.writeUint8(e, 119);
      encoding.writeVarString(e, a.value);
      return;
    case "Int": {
      const n = a.value;
      if (n >= -0x7fffffff && n <= 0x7fffffff) {
        encoding.writeUint8(e, 125);
        encoding.writeVarInt(e, n);
      } else if (Math.fround(n) === n) {
        encoding.writeUint8(e, 124);
        encoding.writeFloat32(e, n);
      } else if (Number.isSafeInteger(n)) {
        encoding.writeUint8(e, 123);
        encoding.writeFloat64(e, n);
      } else {
        encoding.writeUint8(e, 122);
        encoding.writeBigInt64(e, BigInt(n));
      }
      return;
    }
    case "Float":
      if (Math.fround(a.value) === a.value) {
        encoding.writeUint8(e, 124);
        encoding.writeFloat32(e, a.value);
      } else {
        encoding.writeUint8(e, 123);
        encoding.writeFloat64(e, a.value);
      }
      return;
    case "Array":
      encoding.writeUint8(e, 117);
      encoding.writeVarUint(e, a.items.length);
      for (const x of a.items) encodeAny(e, x);
      return;
    case "Map":
      encoding.writeUint8(e, 118);
      encoding.writeVarUint(e, a.entries.length);
      for (const [k, x] of a.entries) {
        encoding.writeVarString(e, k);
        encodeAny(e, x);
      }
      return;
    case "Buffer":
      encoding.writeUint8(e, 116);
      encoding.writeVarUint8Array(e, a.bytes);
      return;
  }
}

function encoded(a: Any): Uint8Array {
  const e = encoding.createEncoder();
  encodeAny(e, a);
  return encoding.toUint8Array(e);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function beBytes(size: number, put: (d: DataView) => void): Uint8Array {
  const b = new Uint8Array(size);
  put(new DataView(b.buffer));
  return b;
}

/** The value's Yjs `Any` bytes; a one-key wrapper picks a tag yrs never writes itself (f64, f32, bigint, ...). */
function raw(v: Json): Uint8Array {
  const o = json.asObject(v);
  const wrapped = o !== undefined && json.size(o) === 1 ? json.entries(o)[0] : undefined;
  const [k, x] = wrapped ?? ["", null];
  if (wrapped !== undefined && k === "f64") {
    return concat(Uint8Array.of(123), beBytes(8, (d) => d.setFloat64(0, float(x), false)));
  }
  if (wrapped !== undefined && k === "f32") {
    return concat(Uint8Array.of(124), beBytes(4, (d) => d.setFloat32(0, float(x), false)));
  }
  if (wrapped !== undefined && k === "bigint") {
    return concat(Uint8Array.of(122), beBytes(8, (d) => d.setBigInt64(0, BigInt(json.asI64(x) ?? 0), false)));
  }
  if (wrapped !== undefined && k === "undefined") return Uint8Array.of(127);
  if (wrapped !== undefined && k === "buffer") {
    const bytes = (json.asArray(x) ?? [])
      .map((b) => json.asU64(b))
      .filter((b): b is number => b !== undefined)
      .map((b) => b & 0xff);
    return encoded({ kind: "Buffer", bytes: Uint8Array.from(bytes) });
  }
  return encoded(any(v));
}

function position(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/** A page holding one table cell, and the update that sets the cell's `attr` to the fixture value's exact bytes. */
function pageWith(attr: string, value: Json): [Uint8Array, Uint8Array] {
  const doc = new Y.Doc();
  doc.clientID = 7;
  const frag = doc.getXmlFragment(FRAGMENT);
  let cell!: Y.XmlElement;
  doc.transact(() => {
    const table = new Y.XmlElement("table");
    frag.insert(frag.length, [table]);
    const row = new Y.XmlElement("tableRow");
    table.insert(table.length, [row]);
    cell = new Y.XmlElement("tableCell");
    row.insert(row.length, [cell]);
    const para = new Y.XmlElement("paragraph");
    cell.insert(cell.length, [para]);
    para.insert(para.length, [new Y.XmlText("x")]);
  });
  const made = Y.encodeStateAsUpdate(doc);
  const before = Y.encodeStateVector(doc);
  cell.setAttribute(attr, MARK);
  const set = Y.encodeStateAsUpdate(doc, before);
  const mark = encoded({ kind: "String", value: MARK });
  const at = position(set, mark);
  if (at < 0) throw new Error("no mark");
  return [made, concat(set.subarray(0, at), raw(value), set.subarray(at + mark.length))];
}

function apply(doc: Y.Doc, updates: Uint8Array[]): void {
  doc.transact(() => {
    for (const u of updates) Y.applyUpdate(doc, u);
  });
}

const pick = (v: Json | undefined, k: string | number): Json | undefined =>
  typeof k === "number" ? json.asArray(v)?.[k] : json.isObject(v) ? json.get(v, k) : undefined;

/** What the read gives the cell's `attr`, and whether the read reported damage. */
function reads(updates: [Uint8Array, Uint8Array], attr: string): [Json, boolean] {
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment(FRAGMENT);
  apply(doc, updates);
  const page = readY(frag).toJson();
  const cell = pick(pick(pick(pick(pick(pick(page, "content"), 0), "content"), 0), "content"), 0);
  expect(json.eq(pick(cell, "type"), "tableCell"), json.stringify(page)).toBe(true);
  const damage = readFull(frag).damage;
  return [json.clone(pick(pick(cell, "attrs"), attr) ?? null), damage.elements > 0 || damage.lossy.size > 0];
}

function vector(): JsonObject[] {
  const v = json.parse(FIXTURE) as JsonObject;
  return (json.asArray(json.get(v, "cases")) ?? []).map((c) => c as JsonObject);
}

const field = (o: JsonObject, k: string): Json => json.get(o, k) ?? null;

const unsafeInt = (v: unknown): boolean =>
  typeof v === "bigint" || (typeof v === "number" && Number.isInteger(v) && Math.abs(v) > 2 ** 53 - 1);

describe("table_spans", () => {
  test("the_model_reads_every_stored_span_as_the_shared_vector_says", () => {
    const rows = vector();
    expect(rows.length, "the vector as copied").toBe(35);
    const wrong: string[] = [];
    for (const row of rows) {
      const attr = json.asStr(field(row, "attr")) ?? "";
      const [made, set] = pageWith(attr, field(row, "value"));
      const [got, damaged] = reads([made, set], attr);
      expect(damaged, `a stored span never makes the cell unreadable: ${json.stringify(row)}`).toBe(false);
      if (!json.eq(got, field(row, "model_reads"))) {
        wrong.push(
          `${attr} ${json.stringify(field(row, "value"))} reads ${json.stringify(got)}, vector says ${json.stringify(field(row, "model_reads"))}`,
        );
      }
    }
    expect(wrong.length === 0, `${wrong.length} rows:\n${wrong.join("\n")}`).toBe(true);
  });

  /** The vector's `model_reads` and the editor's `attr-cases.json` `clean` values agree.
   * The comparison covers tableCell spans represented in both. */
  test("model_reads_is_the_editor_attr_cases_rule", () => {
    const cases = (json.asArray(json.parse(ATTR_CASES)) ?? []).map((c) => c as JsonObject);
    const editor = (attr: string, value: Json): Json | undefined => {
      const hit = cases.find(
        (c) =>
          json.eq(field(c, "node"), "tableCell") &&
          json.eq(field(c, "attr"), attr) &&
          json.eq(field(c, "value"), value) &&
          field(c, "with") === null,
      );
      return hit === undefined ? undefined : json.clone(field(hit, "clean"));
    };
    let both = 0;
    for (const row of vector()) {
      const attr = json.asStr(field(row, "attr")) ?? "";
      const clean = editor(attr, field(row, "value"));
      if (clean !== undefined) {
        expect(json.eq(field(row, "model_reads"), clean), json.stringify(row)).toBe(true);
        both += 1;
      }
    }
    expect(both >= 4, `the vector and attr-cases.json share ${both} cases`).toBe(true);
  });

  /** A stored colspan of 1e8 reads, and exports, as 1000: the number the editor's rule gives it. */
  test("a_stored_span_of_1e8_exports_as_the_editor_shows_it", () => {
    const [made, set] = pageWith("colspan", 100_000_000);
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment(FRAGMENT);
    for (const u of [made, set]) apply(doc, [u]);
    const html = toHtml(readY(frag), HtmlOpts.default());
    expect(html.includes('colspan="1000"'), html).toBe(true);
  });

  /** Yjs stores a bigint attribute as `5n`; the editor rejects it because `Number.isInteger(5n)` is false.
   * The reader converts it to 5, which HTML exports as `colspan="5"`. */
  test("yrs_cannot_tell_a_bigint_from_an_integer", () => {
    const [made, set] = pageWith("colspan", { bigint: 5 });
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment(FRAGMENT);
    for (const u of [made, set]) apply(doc, [u]);
    let cell: Y.XmlElement | undefined;
    for (const n of frag.createTreeWalker(() => true)) {
      if (n instanceof Y.XmlElement && n.nodeName === "tableCell") {
        cell = n;
        break;
      }
    }
    const got: unknown = cell?.getAttribute("colspan");
    expect(got).toBe(5n);
    const html = toHtml(readY(frag), HtmlOpts.default());
    expect(html.includes('colspan="5"'), html).toBe(true);
  });

  /** The library writes only safe JS integers to Yjs, which encodes them as varints.
   * The JSON case includes the largest safe integer, 2^53 − 1, as a file size. */
  test("the_model_never_writes_a_bigint", () => {
    const p = { type: "paragraph", attrs: { indent: 8 }, content: [{ type: "text", text: "x" }] };
    const file = {
      type: "file",
      attrs: { size: 9_007_199_254_740_991, name: "f", blobId: "019a8f2e-7c1d-7a3b-9c2e-0123456789ab" },
    };
    const d = validate({ type: "doc", content: [p, file] });
    const doc = new Y.Doc();
    const frag = doc.getXmlFragment(FRAGMENT);
    doc.transact(() => writeY(frag, d));
    const els: Y.XmlElement[] = [];
    for (const n of frag.createTreeWalker(() => true)) if (n instanceof Y.XmlElement) els.push(n);
    expect(els.length >= 2, "both blocks written").toBe(true);
    expect(
      els.some((e) => Object.values(e.getAttributes() as Record<string, unknown>).some(unsafeInt)),
      "an integer yrs writes as a BigInt",
    ).toBe(false);
  });
});
