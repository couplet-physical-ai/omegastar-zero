/**
 * Conversion tasks for v0.1 pages, revisions, comments, and templates run in the blocking pool.
 * They register in `blocking.ts` as `docs.<name>`. A spawned task on Bun's event loop would still block other requests.
 *
 * Each pool worker loads this file, so imports must stay pure. v0.1 content arrives as column bytes. Documents
 * return as JSON text, and Yjs state returns as bytes.
 */

import * as Y from "yjs";

import { OmzError, jsonText, parseJsonBytes } from "../../core/worker.ts";
import { type Doc, FRAGMENT, fromMarkdown, mentions, Node, repair, toText, writeY } from "../../lib/docmodel/index.ts";

import { prepareText, type PreparedText } from "./pages_prepare.ts";
import * as content from "./upgrade/content.ts";
import type { Refs, Value } from "./upgrade/content.ts";

/** A fallback page keeps at most this many characters of its v0.1 text. */
export const FALLBACK_CHARS = 1_000_000;

/** A full Yjs update holding `doc`, as the editor's collaboration document stores it. */
export function yState(doc: Doc): Uint8Array {
  const ydoc = new Y.Doc();
  const frag = ydoc.getXmlFragment(FRAGMENT);
  ydoc.transact(() => {
    writeY(frag, doc);
  });
  return Y.encodeStateAsUpdate(ydoc);
}

/** A v0.1 page body to convert. */
export interface PageIn {
  /** `docs_v1_pages.content`'s bytes */
  content: Uint8Array;
  refs: Refs;
  plain_text: string;
}

/** A converted page: the stored columns (JSON as text), the Yjs state and the people it mentions. */
export interface PageOut {
  /** Some block needed more than the v0.1 rewrites, or the document was refused and kept as text */
  damaged: boolean;
  /** `content_json`'s text */
  json: string;
  text: string;
  /** `outline`'s text */
  outline: string;
  state: Uint8Array;
  mentions: string[];
}

/** A v0.1 revision or template body. */
export interface BodyIn {
  /** The `content` column's bytes */
  content: Uint8Array;
  refs: Refs;
}

/** A converted revision: `content_json`'s text and the Yjs state. */
export interface VersionOut {
  json: string;
  state: Uint8Array;
}

/** A v0.1 comment. */
export interface CommentIn {
  body: string;
  refs: Refs;
}

/** A converted comment: `body_json`'s text, `body_text` and the people it mentions. */
export interface CommentOut {
  json: string;
  text: string;
  mentions: string[];
}

function fallback(text: string): [PreparedText, Doc] {
  const kept = Array.from(text).slice(0, FALLBACK_CHARS).join("");
  const doc = repair(Node.element("doc", {}, [content.unreadable(kept)]));
  return [prepareText(doc), doc];
}

/** Tasks by name (`runBlocking("docs.<name>", args)`). */
export const tasks = {
  /** One page: converted, prepared (refused content falls back to its plain text), its Yjs state and mentions. */
  upgradePage(args: PageIn): PageOut {
    const converted = content.page(parseJsonBytes(args.content) as Value, args.refs, args.plain_text);
    // `prepare(..).ok()`: a refused document (an `Err`) falls back; anything else is a bug and propagates.
    let prepared: PreparedText | null;
    try {
      prepared = prepareText(converted.doc);
    } catch (error) {
      if (!(error instanceof OmzError)) throw error;
      prepared = null;
    }
    const damaged = converted.damaged > 0 || prepared === null;
    const [p, doc] = prepared !== null ? [prepared, converted.doc] : fallback(args.plain_text);
    return {
      damaged,
      json: p.json,
      text: p.text,
      outline: jsonText(p.outline),
      state: yState(doc),
      mentions: mentions(doc),
    };
  },
  /** One revision as an automatic version. */
  upgradeVersion(args: BodyIn): VersionOut {
    const value = parseJsonBytes(args.content) as Value;
    const doc = content.page(value, args.refs, content.allText(value)).doc;
    return { json: jsonText(doc.toJson()), state: yState(doc) };
  },
  /** One comment as a page-level thread's body. */
  upgradeComment(args: CommentIn): CommentOut {
    const read = fromMarkdown(content.commentMarkdown(args.body));
    const doc = content.page(read.toJson() as Value, args.refs, args.body).doc;
    return { json: jsonText(doc.toJson()), text: toText(doc), mentions: mentions(doc) };
  },
  /** One template. */
  upgradeTemplate(args: BodyIn): string {
    const value = parseJsonBytes(args.content) as Value;
    return jsonText(content.page(value, args.refs, content.allText(value)).doc.toJson());
  },
};
