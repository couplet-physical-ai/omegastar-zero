// Property: arbitrary Yjs content produces a document with storable derived strings.
// The JSON round trip must work through `serde_json`.
// Inputs include known and unknown elements, arbitrary attrs and formatting, and text with U+0000 or controls.
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as Y from "yjs";
import { FRAGMENT, HtmlOpts, MarkdownOpts, readFull, renderPage } from "../../index.ts";
import * as json from "../../json.ts";
import { JsonFloat } from "../../json.ts";
import type { Json } from "../../json.ts";
import { docStorableResult, storable, storableJson } from "../storable.test.ts";

/** One planted Yjs child. */
type YNode =
  | { kind: "El"; tag: string; attrs: [string, Json][]; kids: YNode[] }
  | { kind: "Text"; runs: [string, [string, Json][]][] };

const TAGS = [
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "blockquote",
  "codeBlock",
  "table",
  "tableRow",
  "tableCell",
  "tableHeader",
  "image",
  "file",
  "linkCard",
  "embed",
  "panel",
  "expand",
  "columns",
  "column",
  "mention",
  "date",
  "status",
  "emoji",
  "math",
  "entityLink",
  "pageLink",
  "hardBreak",
  "decisionList",
  "decisionItem",
  "mathBlock",
  "__proto__",
  "constructor",
  "fut\u0000ure",
];
const KEYS = [
  "blockId",
  "level",
  "textAlign",
  "indent",
  "language",
  "title",
  "label",
  "email",
  "id",
  "kind",
  "text",
  "alt",
  "caption",
  "src",
  "url",
  "href",
  "latex",
  "name",
  "char",
  "colspan",
  "colwidth",
  "width",
  "tone",
  "date",
  "__proto__",
  "x\u0000y",
];
const MARKS = ["bold", "italic", "code", "link", "highlight", "textColor", "comment--AbCd1234", "fut\u0000"];

function text(): fc.Arbitrary<string> {
  const chars = fc.constantFrom("a", "é", " ", "\n", "\u0000", "\u0001", "\u001f", "\u007f", "\ufeff", "<", "&", "😀");
  return fc.array(chars, { maxLength: 11 }).map((c) => c.join(""));
}

function value(): fc.Arbitrary<Json> {
  return fc.oneof(
    text(),
    fc.constantFrom("pgen000001", "https://a.example/\u0000", "a@b.c", "2026-11-13", "rust"),
    fc.integer({ min: -2147483648, max: 2147483647 }),
    fc.constant(new JsonFloat(1e300)),
    fc.boolean(),
    fc.array(text(), { maxLength: 2 }),
  );
}

function attrs(): fc.Arbitrary<[string, Json][]> {
  return fc.array(fc.tuple(fc.constantFrom(...KEYS), value()), { maxLength: 3 });
}

function y(): fc.Arbitrary<YNode> {
  const mark = fc.tuple(
    fc.constantFrom(...MARKS),
    fc.oneof(
      fc.constant<Json>({}),
      value().map((v): Json => ({ href: v, color: v })),
    ),
  );
  const run = fc.tuple(text(), fc.array(mark, { maxLength: 1 }));
  const leaf = fc.array(run, { minLength: 1, maxLength: 2 }).map((runs): YNode => ({ kind: "Text", runs }));
  // proptest `prop_recursive(4, 48, 4, ..)`: at most 4 levels of elements above the text runs.
  const level = (depth: number): fc.Arbitrary<YNode> => {
    if (depth === 0) return leaf;
    const inner = level(depth - 1);
    const el = fc
      .tuple(fc.constantFrom(...TAGS), attrs(), fc.array(inner, { maxLength: 3 }))
      .map(([tag, a, kids]): YNode => ({ kind: "El", tag, attrs: a, kids }));
    return fc.oneof(leaf, el);
  };
  return level(4);
}

/** `Any::from_json(&v.to_string())`: the JSON value as yjs stores it. */
function anyOf(v: Json): unknown {
  if (json.isNumber(v)) return json.asF64(v);
  if (Array.isArray(v)) return v.map(anyOf);
  if (json.isObject(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of json.entries(v)) {
      Object.defineProperty(out, k, { value: anyOf(x), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return v;
}

function build(parent: Y.XmlFragment | Y.XmlElement, node: YNode): void {
  if (node.kind === "El") {
    const e = new Y.XmlElement(node.tag);
    parent.push([e]);
    for (const [k, v] of node.attrs) e.setAttribute(k, anyOf(v) as string);
    for (const k of node.kids) build(e, k);
    return;
  }
  const t = new Y.XmlText();
  parent.push([t]);
  for (const [s, marks] of node.runs) {
    const a: Record<string, unknown> = {};
    for (const [k, v] of marks) {
      Object.defineProperty(a, k, { value: anyOf(v), enumerable: true, writable: true, configurable: true });
    }
    t.insert(t.length, s, a);
  }
}

function cases(): number {
  const raw = process.env.DOCMODEL_CASES;
  const n = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 128;
}

describe("storable::generate", () => {
  test("yjs_reads_are_storable", async () => {
    await fc.assert(
      fc.property(fc.array(y(), { minLength: 1, maxLength: 5 }), (planted) => {
        const doc = new Y.Doc();
        const frag = doc.getXmlFragment(FRAGMENT);
        doc.transact(() => {
          for (const n of planted) build(frag, n);
        });
        const read = readFull(frag);
        expect([docStorableResult(read.doc), read.doc.toJson()]).toEqual([undefined, read.doc.toJson()]);
        expect(() => storableJson(read.damage.toJSON())).not.toThrow();
        const page = renderPage(frag);
        const outs = [page.text(), page.markdown(MarkdownOpts.default()), page.html(HtmlOpts.default())];
        expect([outs.every((s) => storable(s)), outs]).toEqual([true, outs]);
      }),
      { numRuns: cases() },
    );
  });
});
