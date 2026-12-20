// The document tree (ProseMirror JSON shape) and the result types of the public API.
import { z } from "zod";
import * as json from "./json.ts";
import type { Json, JsonObject } from "./json.ts";
import { repair } from "./repair.ts";

/** One ProseMirror node: `{"type", "attrs", "content", "marks", "text"}`. Rust field `kind` is `type` here. */
export class Node {
  type: string;
  attrs: JsonObject;
  content: Node[];
  marks: Mark[];
  text: string | undefined;

  constructor(
    type = "",
    attrs: JsonObject = {},
    content: Node[] = [],
    marks: Mark[] = [],
    text: string | undefined = undefined,
  ) {
    this.type = type;
    this.attrs = attrs;
    this.content = content;
    this.marks = marks;
    this.text = text;
  }

  /** `Node::default()`. */
  static default(): Node {
    return new Node();
  }

  /** `Node::element(kind, attrs, content)`. */
  static element(type: string, attrs: JsonObject = {}, content: Node[] = []): Node {
    return new Node(type, attrs, content);
  }

  /** `Node::text(text, marks)`. */
  static text(text: string, marks: Mark[] = []): Node {
    return new Node("text", {}, [], marks, text);
  }

  /** `Node::is_text` as a function. */
  static isText(n: Node): boolean {
    return n.isText();
  }

  /** `Node::attr_str` as a function. */
  static attrStr(n: Node, name: string): string | undefined {
    return n.attrStr(name);
  }

  /** `Node::block_id` as a function. */
  static blockId(n: Node): string | undefined {
    return n.blockId();
  }

  /** `Node::plain_text` as a function. */
  static plainText(n: Node): string {
    return n.plainText();
  }

  isText(): boolean {
    return this.type === "text";
  }

  /** The string attribute `name`, if set. */
  attrStr(name: string): string | undefined {
    return json.asStr(json.get(this.attrs, name));
  }

  /** The node's `blockId`, if it has one. */
  blockId(): string | undefined {
    return this.attrStr("blockId");
  }

  /** Concatenated text of this node's descendants (inline atoms contribute nothing). */
  plainText(): string {
    const out: string[] = [];
    collectText(this, out);
    return out.join("");
  }

  /** `Node::clone` (deep). */
  clone(): Node {
    return new Node(
      this.type,
      json.clone(this.attrs),
      this.content.map((c) => c.clone()),
      this.marks.map((m) => m.clone()),
      this.text,
    );
  }

  /** `Node == Node` (derive `PartialEq`). */
  eq(other: Node): boolean {
    return nodeEq(this, other);
  }

  /** serde `Serialize`: `{"type", "attrs"?, "content"?, "marks"?, "text"?}`, empties skipped, attr keys sorted. */
  toJSON(): JsonObject {
    return nodeSerde(this);
  }
}

function collectText(node: Node, out: string[]): void {
  if (node.text !== undefined) out.push(node.text);
  for (const child of node.content) collectText(child, out);
}

/** Deep equality of two nodes (Rust's derived `PartialEq`). */
export function nodeEq(a: Node, b: Node): boolean {
  if (a === b) return true;
  if (a.type !== b.type || a.text !== b.text) return false;
  if (a.content.length !== b.content.length || a.marks.length !== b.marks.length) return false;
  if (!json.eq(a.attrs, b.attrs)) return false;
  for (let i = 0; i < a.marks.length; i++) {
    if (!(a.marks[i] as Mark).eq(b.marks[i] as Mark)) return false;
  }
  for (let i = 0; i < a.content.length; i++) {
    if (!nodeEq(a.content[i] as Node, b.content[i] as Node)) return false;
  }
  return true;
}

/** Element-wise `[Node] == [Node]`. */
export function nodesEq(a: readonly Node[], b: readonly Node[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!nodeEq(a[i] as Node, b[i] as Node)) return false;
  return true;
}

/**
 * `serde_json::to_value(&node)`: a `Value`, whose maps are `BTreeMap`s, so every object's keys are in byte order
 * (`attrs`, `content`, `marks`, `text`, `type`). What `Doc::to_json`, `json!({"doc": …})` and every other `Value`
 * built from a node carry.
 */
export function nodeToJson(n: Node): JsonObject {
  const out: JsonObject = {};
  if (json.size(n.attrs) > 0) out.attrs = json.sorted(n.attrs);
  if (n.content.length > 0) out.content = n.content.map(nodeToJson);
  if (n.marks.length > 0) out.marks = n.marks.map(markToJson);
  if (n.text !== undefined) out.text = n.text;
  out.type = n.type;
  return out;
}

/** `serde_json::to_value(&mark)` (`attrs`, `type`: byte order, as a `Value`). */
export function markToJson(m: Mark): JsonObject {
  const out: JsonObject = {};
  if (json.size(m.attrs) > 0) out.attrs = json.sorted(m.attrs);
  out.type = m.type;
  return out;
}

/**
 * serde `Serialize` of a node written straight to text (`serde_json::to_string(&node)`, axum `Json(node)`): struct
 * field order `type`, `attrs`, `content`, `marks`, `text`, with the attr map's keys in byte order.
 */
export function nodeSerde(n: Node): JsonObject {
  const out: JsonObject = { type: n.type };
  if (json.size(n.attrs) > 0) out.attrs = json.sorted(n.attrs);
  if (n.content.length > 0) out.content = n.content.map(nodeSerde);
  if (n.marks.length > 0) out.marks = n.marks.map(markSerde);
  if (n.text !== undefined) out.text = n.text;
  return out;
}

/** serde `Serialize` of a mark written straight to text: `type`, then `attrs`. */
export function markSerde(m: Mark): JsonObject {
  const out: JsonObject = { type: m.type };
  if (json.size(m.attrs) > 0) out.attrs = json.sorted(m.attrs);
  return out;
}

/** A failed read of a document value (`serde_json::Error` from `from_value`); the message is zod's. */
export class DeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DeError";
  }
}

/** `schema.parse(v)`, a failure thrown as `DeError` with zod's message. */
export function deParse<T>(schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v);
  if (!r.success) throw new DeError(z.prettifyError(r.error), { cause: r.error });
  return r.data;
}

function isMap(v: unknown): v is JsonObject {
  return json.isObject(v as Json);
}

function cloneMap(m: JsonObject): JsonObject {
  return json.clone(m);
}

/**
 * A value read as `serde_json::Map<String, Value>` must be an object; boxed floats and raw big integers are numbers,
 * not maps.
 * The deep copy keeps every key, including `__proto__`; `z.record` drops that key, while serde preserves it.
 */
export function jsonMap(): z.ZodType<JsonObject> {
  return z.custom<JsonObject>(isMap).transform(cloneMap);
}

function emptyMap(): JsonObject {
  return {};
}

function emptyList(): never[] {
  return [];
}

function toMark(m: { type: string; attrs: JsonObject }): Mark {
  return new Mark(m.type, m.attrs);
}

function toNode(n: { type: string; attrs: JsonObject; content: Node[]; marks: Mark[]; text?: string | null | undefined }): Node {
  return new Node(n.type, n.attrs, n.content, n.marks, n.text ?? undefined);
}

// `Mark`: `#[serde(rename = "type")] kind`, then `#[serde(default)]` attrs; unknown fields ignored.
const MARK: z.ZodType<Mark> = z
  .object({ type: z.string(), attrs: jsonMap().default(emptyMap) })
  .transform(toMark);

// `Node`: `type` is renamed from `kind`; attrs, content, and marks default to empty values. Text is optional.
// `null` text is `None`, but null attrs, content, or marks are refused. Unknown fields are ignored.
const NODE: z.ZodType<Node> = z
  .object({
    type: z.string(),
    attrs: jsonMap().default(emptyMap),
    content: z.array(z.lazy(() => NODE)).default(emptyList),
    marks: z.array(MARK).default(emptyList),
    text: z.string().nullish(),
  })
  .transform(toNode);

/**
 * `serde_json::from_value::<Node>(v)` throws `DeError` on failure.
 * Attrs are deep copies, unknown fields are ignored, and struct-as-array input is refused.
 */
export function nodeFromJson(v: Json): Node {
  return deParse(NODE, v);
}

/** `serde_json::from_value::<Mark>(v)` (throws `DeError`; the array form is refused). */
export function markFromJson(v: Json): Mark {
  return deParse(MARK, v);
}

/** One ProseMirror mark: `{"type", "attrs"}`. */
export class Mark {
  type: string;
  attrs: JsonObject;

  constructor(type = "", attrs: JsonObject = {}) {
    this.type = type;
    this.attrs = attrs;
  }

  /** `Mark::new(kind)`. */
  static new(type: string): Mark {
    return new Mark(type, {});
  }

  /** `Mark::default()`. */
  static default(): Mark {
    return new Mark();
  }

  clone(): Mark {
    return new Mark(this.type, json.clone(this.attrs));
  }

  eq(other: Mark): boolean {
    return this.type === other.type && json.eq(this.attrs, other.attrs);
  }

  toJSON(): JsonObject {
    return markSerde(this);
  }
}

/** A validated document: the root `doc` node, every attr filled, every block id assigned. */
export class Doc {
  /** Crate-private in Rust (`Doc(node)`): only this library builds a `Doc` from a node. */
  constructor(readonly node: Node) {}

  /** An empty document: one empty paragraph with a fresh block id. */
  static empty(): Doc {
    return repair(Node.element("doc", {}, []));
  }

  root(): Node {
    return this.node;
  }

  /** The top-level blocks. */
  blocks(): Node[] {
    return this.node.content;
  }

  intoNode(): Node {
    return this.node;
  }

  /** ProseMirror JSON (`content_json`) from `Doc::to_json`, with object keys in byte order. */
  toJson(): JsonObject {
    return nodeToJson(this.node);
  }

  /** serde `Serialize` (transparent over the root node): struct field order, as `Json(doc)` writes it. */
  toJSON(): JsonObject {
    return nodeSerde(this.node);
  }

  /** Finds the node whose `blockId` matches, anywhere in the tree. */
  findBlock(blockId: string): Node | undefined {
    return findBlock(this.node, blockId);
  }

  clone(): Doc {
    return new Doc(this.node.clone());
  }

  eq(other: Doc): boolean {
    return nodeEq(this.node, other.node);
  }
}

function findBlock(node: Node, id: string): Node | undefined {
  if (node.blockId() === id) return node;
  for (const c of node.content) {
    const hit = findBlock(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

/** Why `validate` refused a document (serde names in `toJSON`). */
export type SchemaErrorCode =
  | "not_a_node"
  | "unknown_node"
  | "unknown_mark"
  | "unknown_attr"
  | "bad_attr"
  | "missing_attr"
  | "bad_content"
  | "bad_marks"
  | "bad_text"
  | "too_deep"
  | "too_large"
  /** A string holds U+0000, which PostgreSQL `text` and `jsonb` cannot store. */
  | "invalid_character"
  /** A write creates a table over `MAX_TABLE_CELLS` cells, or grows one already over it (`limit`, `blockId`). */
  | "table_too_large";

/** The variants by their Rust names (`SchemaErrorCode::TooLarge` is `SchemaErrorCode.TooLarge`). */
export const SchemaErrorCode = {
  NotANode: "not_a_node",
  UnknownNode: "unknown_node",
  UnknownMark: "unknown_mark",
  UnknownAttr: "unknown_attr",
  BadAttr: "bad_attr",
  MissingAttr: "missing_attr",
  BadContent: "bad_content",
  BadMarks: "bad_marks",
  BadText: "bad_text",
  TooDeep: "too_deep",
  TooLarge: "too_large",
  InvalidCharacter: "invalid_character",
  TableTooLarge: "table_too_large",
} as const satisfies Record<string, SchemaErrorCode>;

/**
 * Describes why `validate` refused a document.
 * `path` is a JSON-pointer-like path to the offending node.
 * `toString()` matches Rust's `Display` (`"{message} (at {path})"`).
 * `toJSON()` matches serde's shape, with `block_id` in snake_case.
 */
export class SchemaError extends Error {
  code: SchemaErrorCode;
  path: string;
  /** The limit passed (`table_too_large`: `MAX_TABLE_CELLS`). */
  limit: number | undefined;
  /** The block the error is about (`table_too_large`: the table's id). */
  blockId: string | undefined;

  /** `SchemaError::new`: an empty path is `/`. */
  constructor(code: SchemaErrorCode, path: string, message: string) {
    super(message);
    this.name = "SchemaError";
    this.code = code;
    this.path = path === "" ? "/" : path;
    this.limit = undefined;
    this.blockId = undefined;
  }

  override toString(): string {
    return `${this.message} (at ${this.path})`;
  }

  clone(): SchemaError {
    const e = new SchemaError(this.code, this.path, this.message);
    e.limit = this.limit;
    e.blockId = this.blockId;
    return e;
  }

  eq(o: SchemaError): boolean {
    return (
      this.code === o.code &&
      this.path === o.path &&
      this.message === o.message &&
      this.limit === o.limit &&
      this.blockId === o.blockId
    );
  }

  toJSON(): JsonObject {
    const out: JsonObject = { code: this.code, path: this.path, message: this.message };
    if (this.limit !== undefined) out.limit = this.limit;
    if (this.blockId !== undefined) out.block_id = this.blockId;
    return out;
  }
}

/** A heading for the outline rail and `#h-` deep links (serde names equal these fields). */
export interface Heading {
  level: number;
  text: string;
  /** The heading anchor id (`#h-<id>`): the heading's blockId. */
  id: string | null;
  blockId: string | null;
}

/** Everything a page points at: drives backlinks, mentions, attachment checks (serde names equal these fields). */
export interface Refs {
  /** External and internal URLs from links, link cards, embeds and image sources (deduplicated, in order). */
  links: string[];
  /** Page ids from `pageLink`, `include`, `childPages` (deduplicated, in order). */
  pageIds: string[];
  /** Person ids of the mentions that have one (bare uuids). A mention with both an id and an email lists its id. */
  mentions: string[];
  /** The address as written of every mention with no id: it names no person (comment bodies stamp ids first). */
  mentionEmails: string[];
  /** Blob ids from images and files. */
  blobIds: string[];
  /** Page attachment ids from images and files. */
  attachmentIds: string[];
  /** Entities linked with `entityLink` as `kind:id`. */
  entities: string[];
}

/** `Refs::default()`. */
export function emptyRefs(): Refs {
  return { links: [], pageIds: [], mentions: [], mentionEmails: [], blobIds: [], attachmentIds: [], entities: [] };
}

// `Heading`: `level: u8`, `text`, `id: Option<String>`, `#[serde(rename = "blockId")] block_id: Option<String>`
// (a missing `Option` reads `None`).
const HEADING = z
  .object({ level: z.int().min(0).max(255), text: z.string(), id: z.string().nullish(), blockId: z.string().nullish() })
  .transform(
    (h): Heading => ({ level: h.level, text: h.text, id: h.id ?? null, blockId: h.blockId ?? null }),
  );

/**
 * `serde_json::from_value::<Heading>(v)`: `level` (`u8`) and `text` are required.
 * A missing `id` or `blockId` becomes `null`.
 */
export function headingFromJson(v: Json): Heading {
  return deParse(HEADING, v);
}

// `Refs`: seven `Vec<String>` fields, all required (no `#[serde(default)]`), serde names in camelCase.
const REFS = z
  .object({
    links: z.array(z.string()),
    pageIds: z.array(z.string()),
    mentions: z.array(z.string()),
    mentionEmails: z.array(z.string()),
    blobIds: z.array(z.string()),
    attachmentIds: z.array(z.string()),
    entities: z.array(z.string()),
  })
  .transform(
    (r): Refs => ({
      links: r.links,
      pageIds: r.pageIds,
      mentions: r.mentions,
      mentionEmails: r.mentionEmails,
      blobIds: r.blobIds,
      attachmentIds: r.attachmentIds,
      entities: r.entities,
    }),
  );

/** `serde_json::from_value::<Refs>(v)`: every field is required (throws `DeError`). */
export function refsFromJson(v: Json): Refs {
  return deParse(REFS, v);
}
