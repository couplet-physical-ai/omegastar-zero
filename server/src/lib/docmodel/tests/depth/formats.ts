// Deep JSON, Markdown and HTML inputs are bounded on a 1 MiB stack. JSON is refused; Markdown and HTML reads flatten
// content at `MAX_DEPTH`.
import { expect, test } from "bun:test";
import * as json from "../../json.ts";
import {
  Doc,
  MAX_DEPTH,
  Node,
  SchemaError,
  SchemaErrorCode,
  fromHtml,
  fromHtmlNoted,
  fromHtmlOnto,
  fromMarkdown,
  fromMarkdownNoted,
  fromMarkdownOnto,
  repair,
  toText,
  validate,
} from "../../index.ts";
import type { Json, JsonObject } from "../../index.ts";
import { DEEP, assertBounded, small } from "./mod.ts";

/** `levels` nested blockquotes around a paragraph, as JSON text. */
function jsonText(levels: number): string {
  const open = '{"type":"blockquote","content":['.repeat(levels);
  const close = "]}".repeat(levels);
  return `{"type":"doc","content":[${open}{"type":"paragraph"}${close}]}`;
}

/** `validate(v)`: the `SchemaError` it refused with, or `undefined` when it validated. */
function refusal(v: Json): SchemaError | undefined {
  try {
    validate(v);
    return undefined;
  } catch (e) {
    if (e instanceof SchemaError) return e;
    throw e;
  }
}

const node = (kind: string, v: Json): JsonObject => ({ type: kind, content: [v] });

/** A value nested `levels` blockquotes deep, built bottom-up. */
function deepValue(levels: number): Json {
  let v: Json = { type: "paragraph" };
  for (let i = 0; i < levels; i++) {
    v = node("blockquote", v);
  }
  return node("doc", v);
}

function mdInputs(): [string, string][] {
  const indented: string[] = [];
  for (let i = 0; i < 400; i++) indented.push(`${"  ".repeat(i)}- level ${i}\n`);
  return [
    ["quotes", `${">".repeat(DEEP)} deep`],
    ["bullets", `${"- ".repeat(DEEP)}deep`],
    ["ordered", `${"1. ".repeat(DEEP)}deep`],
    ["quoted lists", `${"> - ".repeat(DEEP / 2)}deep`],
    ["indented lists", indented.join("")],
    ["emphasis", `${"*".repeat(DEEP)}deep${"*".repeat(DEEP)}`],
    ["links", `${"[".repeat(DEEP)}deep${"](https://x.example)".repeat(DEEP)}`],
    ["inline html", `${"<span>".repeat(DEEP)}deep${"</span>".repeat(DEEP)}`],
    ["html blocks", `${"<div>".repeat(DEEP)}\n\ndeep\n`],
  ];
}

function nested(open: string, close: string): string {
  return `${open.repeat(DEEP)}deep${close.repeat(DEEP)}`;
}

export function tests(): void {
  test("json_10000_deep_is_refused", () => {
    small(() => {
      expect(() => json.parse(jsonText(DEEP)), "serde_json stops at 128 levels").toThrow();
      const parsed = json.parse(jsonText(62));
      const e = refusal(parsed);
      if (e === undefined) throw new Error("63 node levels validate");
      expect(e.code).toBe(SchemaErrorCode.TooDeep);
      const ok = json.parse(jsonText(MAX_DEPTH - 3));
      expect(refusal(ok), "48 node levels validate").toBeUndefined();
    });
  });

  test("validate_refuses_a_10000_deep_value", () => {
    small(() => {
      const e = refusal(deepValue(DEEP));
      if (e === undefined) throw new Error("validated");
      expect(e.code).toBe(SchemaErrorCode.TooDeep);
    });
  });

  test("repair_cuts_a_10000_deep_node", () => {
    small(() => {
      let n = Node.element("paragraph", {}, [Node.text("deep", [])]);
      for (let i = 0; i < DEEP; i++) {
        n = Node.element("blockquote", {}, [n]);
      }
      assertBounded("repair", repair(n));
    });
  });

  test("markdown_10000_deep_is_flattened", () => {
    small(() => {
      for (const [label, md] of mdInputs()) {
        const doc = fromMarkdown(md);
        assertBounded(label, doc);
        expect(toText(doc).includes("deep") || label === "indented lists", `${label}: text kept`).toBe(true);
        assertBounded(label, fromMarkdownNoted(md)[0]);
        assertBounded(label, fromMarkdownOnto(Doc.empty(), md));
      }
    });
  });

  test("html_10000_deep_is_flattened", () => {
    small(() => {
      const inputs: [string, string][] = [
        ["<div>", "</div>"],
        ["<blockquote>", "</blockquote>"],
        ["<ul><li>", "</li></ul>"],
        ["<ol><li><p>", "</p></li></ol>"],
        ["<b>", "</b>"],
        ["<span>", "</span>"],
        ["<table><tr><td>", "</td></tr></table>"],
        ["<details><summary>s</summary>", "</details>"],
        ["<div>", ""],
      ];
      for (const [open, close] of inputs) {
        const html = nested(open, close);
        const doc = fromHtml(html);
        assertBounded(open, doc);
        expect(toText(doc).includes("deep"), `${open}: text kept`).toBe(true);
        assertBounded(open, fromHtmlNoted(html)[0]);
        assertBounded(open, fromHtmlOnto(Doc.empty(), html));
      }
    });
  });
}
