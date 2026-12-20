/**
 * Blocking-pool tasks for page reads and creates. Reads parse stored `content_json`, select a section, and render it.
 * Creates parse and prepare new content. Registered in `blocking.ts` as `docs.<name>`.
 *
 * Pure imports only (every pool worker loads this file).
 */

import { jsonText, parseJson, parseJsonBytes } from "../../core/worker.ts";
import { mentions } from "../../lib/docmodel/index.ts";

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
  /** `create`'s `parse` and `prepare`, and the people the new body mentions. */
  pageCreate(args: PageCreateIn): PageCreateOut {
    const content = args.format === "json" ? parseJson(args.text) : args.text;
    const doc = parse(args.format, content);
    const p = prepareText(doc);
    return { json: p.json, text: p.text, outline: jsonText(p.outline), mentions: mentions(doc) };
  },
};
