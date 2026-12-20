// The library's outputs fit PostgreSQL storage. Verified on native PostgreSQL 18.6 (UTF8).
// PostgreSQL `text` rejects only U+0000. `jsonb` rejects the `\u0000` escape and lone surrogates.
// Rust `String` cannot hold lone surrogates.
import { outline, refs, toMarkdown, toText, validate } from "../index.ts";
import type { Doc, Refs } from "../index.ts";
import * as json from "../json.ts";
import type { Json } from "../json.ts";

/** True when `s` (any string the crate hands back) can be stored as PostgreSQL `text`. */
export function storable(s: string): boolean {
  return !s.includes("\u0000");
}

/** Serialized JSON PostgreSQL `jsonb` takes, and that reads back as the same value. Throws the reason otherwise. */
export function storableJson(v: Json): void {
  const text = json.stringify(v);
  if (!storable(text) || text.includes("\\u0000")) throw new Error(`U+0000 in ${text}`);
  const back = json.parse(text);
  if (!json.eq(back, v)) throw new Error(`serde_json round trip changed ${text}`);
}

function refsStorable(r: Refs): boolean {
  const lists = [r.links, r.pageIds, r.mentions, r.blobIds, r.attachmentIds, r.entities];
  return lists.every((l) => l.every((s) => storable(s)));
}

/** Checks every derived string from `doc`: JSON, text, outline, refs and Markdown.
 * Also checks the JSON round trip through `validate`.
 */
export function docStorable(doc: Doc): void {
  storableJson(doc.toJson());
  let again: Doc | undefined;
  try {
    again = validate(doc.toJson());
  } catch {
    again = undefined;
  }
  if (again === undefined || !again.eq(doc)) throw new Error("validate(to_json) is not the document");
  const heads = outline(doc);
  const texts = [toText(doc), toMarkdown(doc)];
  const headsOk = heads.every((h) => storable(h.text) && (h.id === null || storable(h.id)));
  const ok = texts.every((t) => storable(t)) && headsOk && refsStorable(refs(doc));
  if (!ok) throw new Error("U+0000 in text, markdown, outline or refs");
}

/** `doc_storable(..).is_ok()`, with the reason. */
export function docStorableResult(doc: Doc): string | undefined {
  try {
    docStorable(doc);
    return undefined;
  } catch (e) {
    return String(e);
  }
}

// The helper modules hold the tests; they import from this file, so they load once it has evaluated.
await import("./storable/gen.ts");
await import("./storable/nul.ts");
