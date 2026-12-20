/**
 * Version reads and comparisons parse stored `content_json` and render the result. These tasks run in the blocking
 * pool and register in `blocking.ts` as `docs.<name>`.
 *
 * Each pool worker loads this file, so imports must stay pure. Stored content arrives as UTF-8 bytes and returns as
 * JSON text or rendered text. The event loop never parses or walks a whole page.
 */

import { jsonText, parseJsonBytes } from "../../core/worker.ts";
import { type Doc, HtmlOpts, type Json, refs, toHtml, toMarkdownWith, toText } from "../../lib/docmodel/index.ts";

import { docFromWire, docWire } from "./doc_wire.ts";
import { changes, storedDoc } from "./diff.ts";

/** `versions::ReadFormat` (serde snake_case). */
export type ReadFormat = "json" | "text" | "markdown" | "html";

/** A stored document's bytes (`content_json` as PostgreSQL sends it). */
export interface Stored {
  content: Uint8Array;
}

/** What a version read needs to render markdown or HTML. */
export interface ReadArgs extends Stored {
  format: ReadFormat;
  block_ids: boolean;
}

/** The parsed version: its document ([`docWire`]) and the page ids it links to, or the answer when it links none. */
export type ReadOut = { content: string } | { doc: Uint8Array; page_ids: string[] };

/** The second half of a markdown or HTML read: the linked titles the reader may see are known. */
export interface RenderArgs {
  doc: Uint8Array;
  format: ReadFormat;
  block_ids: boolean;
  titles: Record<string, unknown>;
}

/** Version `n` against `m` or the current content. */
export interface DiffArgs {
  from: Uint8Array;
  to: Uint8Array;
}

/** A stored `content_json` as Rust's `Value` read it. */
export function storedValue(bytes: Uint8Array): Json {
  return parseJsonBytes(bytes) as Json;
}

/** `versions.rs` `render`: the version as markdown (ids per `block_ids`) or HTML, titles from `titles`. */
export function render(doc: Doc, format: ReadFormat, blockIds: boolean, titles: Record<string, unknown>): string {
  const title = (id: string): string | undefined => {
    const found = Object.hasOwn(titles, id) ? titles[id] : undefined;
    return typeof found === "string" ? found : undefined;
  };
  switch (format) {
    case "html":
      return toHtml(doc, { ...HtmlOpts.default(), pageTitle: title });
    case "json":
    case "markdown":
    case "text":
      return toMarkdownWith(doc, { blockIds, pageTitle: title });
  }
}

/**
 * Tasks are dispatched by name through `runBlocking("docs.<name>", args)`. JSON values return as core JSON text.
 * Rendered strings return directly, with one copy across threads and another when core writes them.
 */
export const tasks = {
  /** Format `json`: the stored value as it goes on the wire. */
  versionJson(args: Stored): string {
    return jsonText(storedValue(args.content));
  },
  /** Format `text`. */
  versionText(args: Stored): string {
    return toText(storedDoc(storedValue(args.content)));
  },
  /** Formats `markdown` and `html`, first half: the document and its page links; rendered at once without links. */
  versionRead(args: ReadArgs): ReadOut {
    const doc = storedDoc(storedValue(args.content));
    const pageIds = refs(doc).pageIds;
    if (pageIds.length === 0) {
      return { content: render(doc, args.format, args.block_ids, {}) };
    }
    return { doc: docWire(doc), page_ids: [...pageIds] };
  },
  /** Formats `markdown` and `html`, second half. */
  versionRender(args: RenderArgs): string {
    return render(docFromWire(args.doc), args.format, args.block_ids, args.titles);
  },
  /** The `changes` of a diff. */
  versionDiff(args: DiffArgs): string {
    return jsonText(changes(storedDoc(storedValue(args.from)), storedDoc(storedValue(args.to))));
  },
};
