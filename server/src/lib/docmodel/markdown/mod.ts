// Markdown in and out: GitHub-flavoured Markdown plus generic directives (remark-directive syntax).
// The supported dialect includes both.
import type { Range } from "../cmark/mod.ts";
import type { Doc, Node } from "../model.ts";
import { repair } from "../repair.ts";
import { ReadNotes } from "../urls.ts";
import * as read from "./read/mod.ts";
import { fit } from "./read/mod.ts";
import * as write from "./write/mod.ts";

export { fit } from "./read/mod.ts";

/** Resolves a page id to the title the reader sees. */
export type PageTitle = (pageId: string) => string | undefined;

/** Options for `toMarkdownWith`. */
export interface MarkdownOpts {
  /** Emit `<!-- b:ID -->` before every block that has a blockId (for agents targeting blocks). */
  blockIds: boolean;
  /** Resolves a page id to the viewer's title for `:page[Title]{id=…}` (titles are never stored). */
  pageTitle?: PageTitle | undefined;
}
export const MarkdownOpts = {
  default(): MarkdownOpts {
    return { blockIds: false, pageTitle: undefined };
  },
};

/** Parses markdown into a valid document (never fails; unknown syntax stays text). */
export function fromMarkdown(md: string): Doc {
  return fromMarkdownNoted(md)[0];
}

/** `fromMarkdown` plus what the read refused (`ReadNotes`): a refused URL leaves its text, alt or label. */
export function fromMarkdownNoted(md: string): [Doc, ReadNotes] {
  const [raw, notes] = parseRawNoted(md);
  return [fit(repair(raw)), notes];
}

/** `parseRaw` plus the read's `ReadNotes`. */
export function parseRawNoted(md: string): [Node, ReadNotes] {
  const [raw, refusedUrls] = read.parseNoted(md);
  return [raw, new ReadNotes(refusedUrls)];
}

/** The unrepaired tree (ids as written), for callers that settle ids themselves before `repair`. */
export function parseRaw(md: string): Node {
  return read.parse(md);
}

/** `parseRaw` plus each top-level block's UTF-8 byte range in `md`, when the reader can tell. */
export function parseSpans(md: string): [Node, Range[] | undefined] {
  return read.parseSpans(md);
}

/** Each top-level block's markdown, as `toMarkdownWith` writes it (joined by blank lines). */
export function chunks(doc: Doc, opts: MarkdownOpts): string[] {
  return write.chunks(doc, opts);
}

/** Markdown without block ids. */
export function toMarkdown(doc: Doc): string {
  return toMarkdownWith(doc, MarkdownOpts.default());
}

/** Markdown with options. */
export function toMarkdownWith(doc: Doc, opts: MarkdownOpts): string {
  return write.render(doc, opts);
}
