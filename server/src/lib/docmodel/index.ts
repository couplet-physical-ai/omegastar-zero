// Document model: Tiptap schema mirror, validation, Yjs mapping, Markdown/HTML conversion, block operations, and diffs.
// It also handles page access, space keys, link previews, and image sniffing. No I/O, async work, or database access.
//
// Conventions:
// - Public Rust items use camelCase; types use PascalCase; constant names stay unchanged.
// - `Result<T, E>` returns `T` and throws `E`, an `Error` subclass. `toString()` matches Rust `Display`.
//   `toJSON()` matches serde's shape. `Option<T>` maps to `T | undefined`.
// - Yjs functions take the page's `Y.XmlFragment` (`ydoc.getXmlFragment(FRAGMENT)`) directly, not `(txn, frag)`.
// - `Node`, `Mark`, and `Doc` are classes. Their `toJSON()` returns serde's ProseMirror JSON.
import { schema } from "./schema.ts";
import type { Schema } from "./schema.ts";

export * as access from "./access.ts";
export * as keys from "./keys.ts";
export * as netpolicy from "./netpolicy.ts";
export * as sniff from "./sniff.ts";

export * as json from "./json.ts";
export { type Json, JsonFloat, type JsonObject } from "./json.ts";
export { Relative, urlAllowed } from "./attrs.ts";
export { type BlockChange, ChangeKind, diff } from "./diff.ts";
export { HtmlOpts, type Resolve, type ResolveEntity, Width, fromHtml, fromHtmlNoted, toHtml } from "./html/mod.ts";
export { newBlockId, seedNewBlockIds, slug } from "./ids.ts";
export {
  MarkdownOpts,
  type PageTitle,
  fromMarkdown,
  fromMarkdownNoted,
  toMarkdown,
  toMarkdownWith,
} from "./markdown/mod.ts";
export {
  PERSON_ID_PATTERN,
  People,
  type PersonId,
  mentionAddresses,
  mentionPersonId,
  mentions,
  nameMentions,
  normalizeMentions,
} from "./mentions.ts";
export { fromHtmlOnto, fromMarkdownOnto, keepUnchanged } from "./merge/mod.ts";
export {
  DeError,
  Doc,
  type Heading,
  headingFromJson,
  Mark,
  Node,
  type Refs,
  refsFromJson,
  SchemaError,
  SchemaErrorCode,
  emptyRefs,
  markFromJson,
  markToJson,
  nodeEq,
  nodeFromJson,
  nodeToJson,
  nodesEq,
} from "./model.ts";
export { Applied, BlockOp, OpError, type OpErrorVariant, applyOps, applyToDoc } from "./ops/mod.ts";
export { BLOCK_OP_SCHEMA, blockOpFromSerde } from "./ops/serde.ts";
export { BlockConflict, ConflictKind, RebaseConflict, rebaseOnto, rebaseRead } from "./rebase/mod.ts";
export { PageRender, renderHtml, renderMarkdown, renderPage, renderText } from "./render/mod.ts";
export { repair } from "./repair.ts";
export { repairFull } from "./repair/full.ts";
export {
  type AttrSpec,
  AttrType,
  type MarkSpec,
  type NodeSpec,
  SCHEMA_JSON,
  type Schema,
  attrNeeded,
  schemaError,
  schemaVersion,
} from "./schema.ts";
export { checkStorable, checkTables, outline, refs, toText } from "./text.ts";
export { ReadNotes } from "./urls.ts";
export { MAX_DEPTH, MAX_NODES, MAX_TABLE_CELLS, MAX_TEXT, validate, validateBlocks } from "./validate.ts";
export {
  type AttrReplaced,
  Damage,
  FRAGMENT,
  type Kept,
  KeptWhy,
  MAX_YJS_DELETE_DEPTH,
  PageRead,
  UnknownElement,
  UnreadBlock,
  UnreadInline,
  WriteSource,
  Written,
  checkUnreadInline,
  ensureBlockIds,
  readFull,
  readWithAliases,
  readY,
  writeY,
  writeYChecked,
  writeYCheckedByReading,
} from "./yjs/mod.ts";

/** The parsed schema this library validates against. */
export function docSchema(): Schema {
  return schema();
}
