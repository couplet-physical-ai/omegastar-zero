/**
 * Blocking-pool tasks for page reads and creates. Reads parse stored `content_json`, select a section, and render it.
 * Creates parse and prepare new content. Registered in `blocking.ts` as `docs.<name>`.
 *
 * Pure imports only (every pool worker loads this file).
 */

import { jsonText, parseJson, parseJsonBytes } from "../../core/worker.ts";
import { type Heading, mentions } from "../../lib/docmodel/index.ts";

import { lenient, parse, prepareText, render, section } from "./pages_prepare.ts";

/** A page read's content. */
export interface PageRenderIn {
  /** `content_json`'s bytes */
  content: Uint8Array;
  /** `?block=`: that block alone, or a heading's section */
  block: string | null;
  format: string;
}

/** The read content: core's JSON text of a document, a rendered string (or null), or no such block. */
export type PageRenderOut = { json: string } | { value: string | null } | { missing: true };

/** A new page's content: the markdown or HTML string, or the JSON content's text (core's writer). */
export interface PageCreateIn {
  format: "json" | "markdown" | "html";
  text: string;
}

/** What `create` stores and tells: the prepared columns (JSON as text) and the people the body mentions. */
export interface PageCreateOut {
  /** `content_json`'s text */
  json: string;
  text: string;
  /** `outline`'s text */
  outline: string;
  mentions: string[];
}

/** Tasks by name (`runBlocking("docs.<name>", args)`). */
export const tasks = {
  /** `lenient`, `section` (`404 block` when it is not there) and `render`. */
  pageRender(args: PageRenderIn): PageRenderOut {
    let doc = lenient(parseJsonBytes(args.content));
    if (args.block !== null) {
      const part = section(doc, args.block);
      if (part === null) return { missing: true };
      doc = part;
    }
    if (args.format === "json") {
      return { json: jsonText(doc.toJson()) };
    }
    return { value: render(args.format, doc) as string | null };
  },
  /** A page's stored `outline` (its bytes) as the JSON text a read answers ([`outlineOf`]). */
  outlineText(args: { outline: Uint8Array }): string {
    return jsonText(outlineOf(parseJsonBytes(args.outline)));
  },
  /** `create`'s `parse` and `prepare`, and the people the new body mentions. */
  pageCreate(args: PageCreateIn): PageCreateOut {
    const content = args.format === "json" ? parseJson(args.text) : args.text;
    const doc = parse(args.format, content);
    const p = prepareText(doc);
    return { json: p.json, text: p.text, outline: jsonText(p.outline), mentions: mentions(doc) };
  },
};

/** `serde_json::from_value::<Vec<Heading>>(v).unwrap_or_default()`: any element that does not fit empties it. */
export function outlineOf(v: unknown): Heading[] {
  if (!Array.isArray(v)) return [];
  const out: Heading[] = [];
  for (const item of v) {
    const h = headingOf(item);
    if (h === null) return [];
    out.push(h);
  }
  return out;
}

function optStr(v: unknown): string | null | false {
  if (v === undefined || v === null) return null;
  return typeof v === "string" ? v : false;
}

function headingOf(item: unknown): Heading | null {
  let level: unknown;
  let text: unknown;
  let id: unknown;
  let blockId: unknown;
  if (Array.isArray(item)) {
    if (item.length !== 4) return null;
    [level, text, id, blockId] = item as unknown[];
  } else if (typeof item === "object" && item !== null) {
    const o = item as Record<string, unknown>;
    if (!Object.hasOwn(o, "level") || !Object.hasOwn(o, "text")) return null;
    level = o["level"];
    text = o["text"];
    id = Object.hasOwn(o, "id") ? o["id"] : null;
    blockId = Object.hasOwn(o, "blockId") ? o["blockId"] : null;
  } else {
    return null;
  }
  if (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 255) return null;
  if (typeof text !== "string") return null;
  const i = optStr(id);
  const b = optStr(blockId);
  if (i === false || b === false) return null;
  return { level, text, id: i, blockId: b };
}
