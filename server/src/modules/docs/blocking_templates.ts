/**
 * The blocking-pool tasks of templates (`templates.rs` parsed, read and prepared template documents on tokio's
 * multi-thread runtime). Registered in `blocking.ts` as `docs.<name>`. Pure imports only.
 */

import { jsonText, parseJson, parseJsonBytes } from "../../core/worker.ts";
import { Doc } from "../../lib/docmodel/index.ts";

import { docFromWire, docWire } from "./doc_wire.ts";
import { lenient, parse, prepareText } from "./pages_prepare.ts";

/** A body's `content` (its JSON text, core's writer) or `markdown`. */
export interface TemplateBody {
  format: "json" | "markdown";
  text: string;
}

/** A template document: one parsed from a body ([`docWire`]), a stored `content_json`'s bytes, or the empty one. */
export type TemplateSource = { doc: Uint8Array } | { content: Uint8Array } | { empty: true };

/** The stored columns of a template or of a page made from one (JSON as core's text). */
export interface TemplatePrepared {
  json: string;
  text: string;
  outline: string;
}

function docOf(src: TemplateSource): Doc {
  if ("doc" in src) return docFromWire(src.doc);
  if ("content" in src) return lenient(parseJsonBytes(src.content));
  return Doc.empty();
}

/** Tasks by name (`runBlocking("docs.<name>", args)`). */
export const tasks = {
  /** `body_doc`'s parse of `content` or `markdown`. */
  templateParse(args: TemplateBody): Uint8Array {
    const content = args.format === "json" ? parseJson(args.text) : args.text;
    return docWire(parse(args.format, content));
  },
  /** `prepare` of a template document. */
  templatePrepare(args: TemplateSource): TemplatePrepared {
    const p = prepareText(docOf(args));
    return { json: p.json, text: p.text, outline: jsonText(p.outline) };
  },
  /** A stored template as `docs.template_get` answers its content: `lenient(stored).to_json()`. */
  templateJson(args: { content: Uint8Array }): string {
    return jsonText(lenient(parseJsonBytes(args.content)).toJson());
  },
};
