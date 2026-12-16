// @vitest-environment jsdom
// The shared span vector (fixtures/table_spans.json, byte-identical to omega-star-core's docmodel fixture; the
// room, the server's reader and this editor run it): each value as Yjs hands it to the editor, then kept or not
// (`accepted`) and the span the editor reads (`model_reads`) on every path: the sanitizer, the live schema, the count.
// A bigint is never stored (Docs rooms refuse any update carrying one), so for those rows only `accepted` is compared.
import "../editor/testing/setup";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { getSchema } from "@tiptap/core";
import { attrError, nodeAttrs } from "./check";
import { nodeSpec } from "./spec";
import { buildExtensions } from "../editor/impl/extensions";
import { guardAttrs } from "../editor/impl/attrGuard";
import { rowSpans } from "../editor/tableDom";

type Case = { attr: "colspan" | "rowspan"; value: unknown; accepted: boolean; model_reads: number };
const FILE = resolve(process.cwd(), "../contract/docs/schema/fixtures/table_spans.json");
const { cases } = JSON.parse(readFileSync(FILE, "utf8")) as { cases: Case[] };

/** The JS value a wrapper names (JSON cannot write these): Yjs carries each one to the editor as it is. */
const WRAPPERS: Record<string, (x: never) => unknown> = {
  f64: (x: number | string) => Number(x),
  f32: (x: number) => Math.fround(x),
  bigint: (x: number) => BigInt(x),
  undefined: () => undefined,
  buffer: (x: number[]) => Uint8Array.from(x),
};
function jsValue(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const keys = Object.keys(v);
  return keys.length === 1 && (keys[0]!) in WRAPPERS ? WRAPPERS[keys[0]!]!((v as Record<string, never>)[keys[0]!]!) : v;
}

/** The value a peer's update leaves on a cell element, read back from a second doc. */
function throughYjs(attr: string, v: unknown): unknown {
  const a = new Y.Doc();
  const cell = new Y.XmlElement("tableCell");
  a.getXmlFragment("default").insert(0, [cell]);
  cell.setAttribute(attr, v as string);
  const b = new Y.Doc();
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  return (b.getXmlFragment("default").get(0) as Y.XmlElement).getAttribute(attr);
}

const schema = getSchema(buildExtensions());
guardAttrs(schema);
const show = (v: unknown) => (typeof v === "bigint" ? `${v}n` : v instanceof Uint8Array ? `Uint8Array[${v}]` : Object.is(v, -0) ? "-0" : JSON.stringify(v) ?? String(v));

/** What the editor does with one value: kept as valid, and the span read by the sanitizer (DocStatic, Yjs to JSON),
 * by the live schema (y-tiptap builds the node) and by the table count (tableDom's rowSpans). */
function editorReads(c: Case) {
  const v = throughYjs(c.attr, jsValue(c.value));
  const spec = nodeSpec("tableCell")!.attrs.find((a) => a.name === c.attr)!;
  const live = schema.node("tableCell", { [c.attr]: v }, schema.nodes.paragraph!.create()).attrs[c.attr];
  const span = rowSpans(1, () => ({ [c.attr]: v }));
  const counted = c.attr === "colspan" ? span.sum : (span.tall[0] ?? 1);
  return { accepted: attrError(spec, v) === null, model_reads: nodeAttrs("tableCell", { [c.attr]: v })[c.attr], live, counted };
}

describe("table_spans.json (shared with docs-model and docs-server)", () => {
  it("is the vector the three of us agreed: colspan and rowspan cases", () => {
    expect(cases.length).toBeGreaterThanOrEqual(35);
    expect(new Set(cases.map((c) => c.attr))).toEqual(new Set(["colspan", "rowspan"]));
  });

  const stored = cases.filter((c) => typeof jsValue(c.value) !== "bigint");
  const neverStored = cases.filter((c) => typeof jsValue(c.value) === "bigint");

  it.each(stored.map((c) => [`${c.attr} ${show(jsValue(c.value))}`, c] as const))("%s", (_name, c) => {
    const want = { accepted: c.accepted, model_reads: c.model_reads, live: c.model_reads, counted: c.model_reads };
    expect(editorReads(c)).toEqual(want);
  });

  it.each(neverStored.map((c) => [`${c.attr} ${show(jsValue(c.value))}`, c] as const))("%s: refused, never stored", (_name, c) => {
    expect([c.accepted, editorReads(c).accepted]).toEqual([false, false]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
