/**
 * Validates and prepares stored page content for rendering.
 * Pure imports let blocking-pool workers parse and render pages off the event loop.
 */

import { OmzError, jsonText, sortKeys } from "../../core/worker.ts";
import {
  checkTables,
  Doc,
  fromHtml,
  fromMarkdown,
  type Heading,
  HtmlOpts,
  json as jsonValue,
  Node,
  nodeFromJson,
  outline,
  repair,
  SchemaError,
  toHtml,
  toMarkdown,
  toText,
  validate,
} from "../../lib/docmodel/index.ts";

import { MAX_CONTENT_BYTES } from "./limits.ts";

/** A document refused by the schema: `400 docs_invalid_content`, naming the node. */
export function invalidContent(e: SchemaError): OmzError {
  return OmzError.domain(
    400,
    "docs_invalid_content",
    `content does not fit the document schema: ${e.message} (at ${e.path})`,
    "Fix the node at that path, or send Markdown with format markdown.",
  );
}

function tooLarge(): OmzError {
  return OmzError.domain(
    413,
    "docs_content_too_large",
    `a page holds at most ${MAX_CONTENT_BYTES} bytes of content`,
    "Split the page into child pages.",
  );
}

/** A stored document read leniently: what does not parse reads as an empty page. */
export function lenient(stored: unknown): Doc {
  let node: Node;
  try {
    node = nodeFromJson(stored as Parameters<typeof nodeFromJson>[0]);
  } catch {
    node = Doc.empty().intoNode();
  }
  return repair(node);
}

/** What a page row stores of its document. */
export interface Prepared {
  json: unknown;
  text: string;
  outline: unknown;
}

/**
 * `serde_json::to_value(outline(doc))`: a `Value`, so each heading's keys come out sorted
 * (`blockId`, `id`, `level`, `text`).
 */
function outlineValue(headings: Heading[]): unknown {
  return headings.map((h) => sortKeys({ level: h.level, text: h.text, id: h.id ?? null, blockId: h.blockId ?? null }));
}

/** The stored columns of `doc`, refused when it is larger than a page holds. */
export function prepare(doc: Doc): Prepared {
  const p = prepareText(doc);
  return { json: p.stored, text: p.text, outline: p.outline };
}

/** [`prepare`] with the stored JSON's text too (core's writer: what a jsonb bind of `json` sends). */
export interface PreparedText {
  /** `doc.to_json()` */
  stored: unknown;
  /** Its JSON text */
  json: string;
  text: string;
  outline: unknown;
}

/** [`prepare`], keeping the JSON text it measures. */
export function prepareText(doc: Doc): PreparedText {
  try {
    checkTables(doc, undefined);
  } catch (e) {
    if (e instanceof SchemaError) throw invalidContent(e);
    throw e;
  }
  const stored = doc.toJson();
  const json = jsonText(stored);
  // `json.to_string().len()`: floats inside are F64 values, so this is serde_json's text byte for byte.
  if (Buffer.byteLength(json, "utf8") > MAX_CONTENT_BYTES) {
    throw tooLarge();
  }
  return { stored, json, text: toText(doc), outline: outlineValue(outline(doc)) };
}

/** `doc` in `format` (json, markdown, html, text; anything else is null). */
export function render(format: string, doc: Doc): unknown {
  switch (format) {
    case "json":
      return doc.toJson();
    case "markdown":
      return toMarkdown(doc);
    case "html":
      return toHtml(doc, HtmlOpts.default());
    case "text":
      return toText(doc);
    default:
      return null;
  }
}

/** The `level` attr as `Value::as_u64`, default 1. */
function headingLevel(n: Node): number {
  // `as_u64` reads integers only: a stored `2.0` (an F64) is not a level, so it counts as 1.
  return jsonValue.asU64(jsonValue.get(n.attrs, "level")) ?? 1;
}

/** The block `blockId` alone, or, for a top-level heading, its section up to the next heading as high. */
export function section(doc: Doc, blockId: string): Doc | null {
  const blocks = doc.blocks();
  const i = blocks.findIndex((b) => b.blockId() === blockId);
  if (i < 0) {
    const n = doc.findBlock(blockId);
    return n === undefined ? null : wrap([n.clone()]);
  }
  const head = blocks[i] as Node;
  if (head.type !== "heading") {
    return wrap([head.clone()]);
  }
  const top = headingLevel(head);
  const rest = blocks.slice(i + 1);
  const e = rest.findIndex((b) => b.type === "heading" && headingLevel(b) <= top);
  const end = e < 0 ? blocks.length : i + 1 + e;
  return wrap(blocks.slice(i, end).map((b) => b.clone()));
}

function wrap(content: Node[]): Doc {
  return repair(Node.element("doc", {}, content));
}

/** The string a Markdown or HTML `content` must be. */
function contentText(v: unknown): string {
  if (typeof v !== "string") {
    throw OmzError.badRequest("docs_invalid_content", "content must be a string for markdown and html");
  }
  return v;
}

/** The document `content` (in `format`) describes. */
export function parse(format: "json" | "markdown" | "html", content: unknown): Doc {
  switch (format) {
    case "json":
      return schemaChecked(() => validate(content as Parameters<typeof validate>[0]));
    case "markdown":
      return fromMarkdown(contentText(content));
    case "html":
      // HTML that needs more than 1,000,000 elements is a schema refusal (docmodel's element cap).
      return schemaChecked(() => fromHtml(contentText(content)));
  }
}

/** Runs `f`, answering a schema refusal as `400 docs_invalid_content`. */
function schemaChecked<T>(f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof SchemaError) throw invalidContent(e);
    throw e;
  }
}
