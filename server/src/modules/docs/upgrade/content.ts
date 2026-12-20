// Converts v0.1 page and comment content to the v0.2 document schema.
//
// v0.1 stored Tiptap JSON from `StarterKit`, link, task list, table and image. It is a subset of the schema.
// Conversion rewrites four differences:
//
// - A mention was `@name` text, or `@Name` text under a `person:<uuid>` link.
// - An image pointed at `/api/v1/docs/attachments/{id}`.
// - Links and images carried Tiptap attrs the schema does not have: `target`, `rel`, `class`, `title`, `height`.
// - Blocks carried no ids.

import { parseUuid } from "../../../core/worker.ts";
import { Doc, json as serde, type Json, type JsonObject, Mark, Node, repair, validateBlocks } from "../../../lib/docmodel/index.ts";

/**
 * A database JSON value (`serde_json::Value`) as core's `parseJson` returns it.
 * Integral floats such as `1.0` are `F64` boxes. Big integers remain raw JSON.
 * The converter preserves both without parsing them as JavaScript numbers.
 */
export type Value = Json;
type Obj = JsonObject;

/** Where v0.1 served an attachment's bytes. */
const V1_ATTACHMENT = "/api/v1/docs/attachments/";

/** What the text of a block that could not be read is kept under. */
export const UNREADABLE =
  "This block could not be converted from the previous version of Docs. Its text is " +
  "kept below, and the original is kept in the docs_v1 tables.";

/** A person a v0.1 `@name` names. */
export interface Person {
  id: string;
  name: string;
}

/** What a v0.1 document points at, in v0.2 terms. */
export interface Refs {
  /** v0.1 attachment ids and their v0.2 file ids. */
  files: Map<string, string>;
  /** Lower-case email addresses and their parts before the `@`, each naming one person who could read the space. */
  names: Map<string, Person>;
}

/** `Refs::default()`. */
export function emptyRefs(): Refs {
  return { files: new Map(), names: new Map() };
}

/** A converted document and how many of its top-level blocks needed more than the v0.1 rewrites. */
export interface Converted {
  doc: Doc;
  damaged: number;
}


/** `Value::Object` (an `F64` box or a raw big integer is a number, not an object). */
function isObj(v: Value | undefined): v is Obj {
  return serde.isObject(v);
}

/** `Value::get(key)`: `undefined` unless `v` is an object holding `key`. */
function get(v: Value | undefined, key: string): Value | undefined {
  return isObj(v) && Object.hasOwn(v, key) ? v[key] : undefined;
}

function asStr(v: Value | undefined): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** `map.insert(key, value)`, safe for `__proto__`. */
function put(o: Obj, key: string, value: Value): void {
  serde.set(o, key, value);
}

/** `Value::clone`: keeps `F64` boxes and raw big integers as they are. */
function clone<T extends Value>(v: T): T {
  return serde.clone(v);
}

/** `o` with its keys in `BTreeMap` order (what a `serde_json::Map` holds after inserts). */
function sortedObj(o: Obj): Obj {
  return serde.fromEntries(serde.entries(o));
}

const ALPHANUMERIC = /^[\p{Alphabetic}\p{N}]$/u;

/** `char::is_alphanumeric`. */
function isAlphanumeric(c: string): boolean {
  return ALPHANUMERIC.test(c);
}

/** UTF-8 length of one code point. */
function charLen(c: string): number {
  const cp = c.codePointAt(0) as number;
  return cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
}

function utf8Len(s: string): number {
  let n = 0;
  for (const c of s) n += charLen(c);
  return n;
}

/** UTF-8 byte offset in `s` → UTF-16 offset (at a char boundary). */
function byteToUtf16(s: string, byte: number): number {
  let b = 0;
  let i = 0;
  for (const c of s) {
    if (b >= byte) break;
    b += charLen(c);
    i += c.length;
  }
  return i;
}

/** `s.parse::<Uuid>().ok()` in hyphenated lower-case form. */
function uuidOf(s: string): string | null {
  const parsed = parseUuid(s);
  return typeof parsed === "string" ? parsed : null;
}


/**
 * `json`, a v0.1 page body, as a v0.2 document.
 * A body that is not a document becomes one panel holding `fallbackText`.
 */
export function page(json: Value, refs: Refs, fallbackText: string): Converted {
  const blocks = get(json, "content");
  if (!Array.isArray(blocks)) {
    const empty = asStr(get(json, "type")) === "doc" && get(json, "content") === undefined;
    if (empty) {
      return { doc: Doc.empty(), damaged: 0 };
    }
    return { doc: repair(docOf([unreadable(fallbackText)])), damaged: 1 };
  }
  let damaged = 0;
  const kept: Node[] = [];
  blocks.forEach((raw, i) => {
    const block = rewrite(raw, refs);
    try {
      validateBlocks([clone(block)] as never, `/content/${i}`);
    } catch {
      damaged += 1;
    }
    const node = nodeFromValue(block);
    kept.push(node ?? unreadable(allText(block)));
  });
  return { doc: repair(docOf(kept)), damaged };
}

function docOf(content: Node[]): Node {
  return Node.element("doc", {}, content);
}

/** A warning panel saying the block could not be read, with its text. */
export function unreadable(text: string): Node {
  const content = [paragraph(UNREADABLE)];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (t !== "") content.push(paragraph(t));
  }
  return Node.element("panel", { kind: "warning" }, content);
}

function paragraph(text: string): Node {
  return Node.element("paragraph", {}, [Node.text(text, [])]);
}

/** Every text string inside `v`, one per line. */
export function allText(v: Value): string {
  const out: string[] = [];
  collectText(v, out);
  return out.join("\n");
}

function collectText(v: Value, out: string[]): void {
  if (typeof v === "string") {
    out.push(v);
  } else if (Array.isArray(v)) {
    for (const i of v) collectText(i, out);
  } else if (isObj(v)) {
    const text = get(v, "text");
    if (text !== undefined) collectText(text, out);
    const content = get(v, "content");
    if (content !== undefined) collectText(content, out);
  }
}

/**
 * `v` with v0.1 mentions as mention nodes and v0.1 attachment images as file images.
 * Links to v0.1 attachments move to the v0.2 content route.
 */
export function rewrite(v: Value, refs: Refs): Value {
  if (!isObj(v)) return clone(v);
  const found = mention(v);
  if (found !== null) return found;
  const out: Obj = {};
  for (const [key, value] of serde.entries(v)) {
    let next: Value;
    if (key === "content") {
      next = Array.isArray(value) ? value.flatMap((i) => expand(i, refs)) : clone(value);
    } else if (key === "marks") {
      next = Array.isArray(value) ? value.map(linkMark) : clone(value);
    } else {
      next = clone(value);
    }
    put(out, key, next);
  }
  if (asStr(get(out, "type")) === "image") {
    image(out, refs.files);
  }
  return out;
}

/** `v` rewritten, with a plain text node split around the `@name` mentions it holds. */
function expand(v: Value, refs: Refs): Value[] {
  return splitNames(v, refs) ?? [rewrite(v, refs)];
}

function splitNames(v: Value, refs: Refs): Value[] | null {
  if (asStr(get(v, "type")) !== "text") return null;
  const rawMarks = get(v, "marks");
  const marks: Value[] = Array.isArray(rawMarks) ? clone(rawMarks) : [];
  const skip = marks.some((m) => {
    const t = asStr(get(m, "type"));
    return t === "link" || t === "code";
  });
  if (skip) return null;
  const text = asStr(get(v, "text"));
  if (text === undefined) return null;
  const found: [Range, Person][] = [];
  for (const [span, name] of atNames(text)) {
    const p = refs.names.get(name);
    if (p !== undefined) found.push([span, p]);
  }
  if (found.length === 0) return null;
  const slice = (from: number, to?: number) =>
    text.slice(byteToUtf16(text, from), to === undefined ? undefined : byteToUtf16(text, to));
  const piece = (part: string): Value => {
    const node: Obj = {};
    if (marks.length > 0) put(node, "marks", clone(marks));
    put(node, "text", part);
    put(node, "type", "text");
    return node;
  };
  const out: Value[] = [];
  let from = 0;
  for (const [span, person] of found) {
    const before = slice(from, span.start);
    if (before !== "") out.push(piece(before));
    const label0 = slice(span.start + 1, span.end);
    const name = person.name.trim();
    const label = name === "" ? label0 : name;
    out.push({ attrs: { id: person.id, label }, type: "mention" });
    from = span.end;
  }
  const rest = slice(from);
  if (rest !== "") out.push(piece(rest));
  return out;
}

/** A byte range `start..end`. */
export interface Range {
  start: number;
  end: number;
}

/**
 * Each `@name` in `text` as v0.1 found it, with its byte range and its lower-case name.
 * The `@` does not follow a letter or digit.
 * The name starts with a letter or digit, runs over letters, digits and `._%+-@`, and drops a trailing `.` or `@`.
 * A name inside an earlier one is left out.
 */
export function atNames(text: string): [Range, string][] {
  const found: [Range, string][] = [];
  let previous = " ";
  let free = 0;
  const cs = Array.from(text);
  let at = 0;
  for (let i = 0; i < cs.length; i++) {
    const c = cs[i] as string;
    if (c === "@" && !isAlphanumeric(previous) && at >= free) {
      let j = i + 1;
      while (j < cs.length) {
        const d = cs[j] as string;
        if (!(isAlphanumeric(d) || "._%+-@".includes(d))) break;
        j++;
      }
      let nameChars = cs.slice(i + 1, j);
      while (nameChars.length > 0) {
        const last = nameChars[nameChars.length - 1] as string;
        if (last !== "." && last !== "@") break;
        nameChars = nameChars.slice(0, -1);
      }
      const name = nameChars.join("");
      const first = nameChars[0];
      if (first !== undefined && isAlphanumeric(first)) {
        free = at + 1 + utf8Len(name);
        found.push([{ start: at, end: free }, name.toLowerCase()]);
      }
    }
    previous = c;
    at += charLen(c);
  }
  return found;
}

/** A text node under a `person:<uuid>` link, as the mention node of that person. */
function mention(map: Obj): Value | null {
  if (asStr(get(map, "type")) !== "text") return null;
  const marks = get(map, "marks");
  if (!Array.isArray(marks)) return null;
  let id: string | null = null;
  for (const m of marks) {
    id = personLink(m);
    if (id !== null) break;
  }
  if (id === null) return null;
  const text = asStr(get(map, "text")) ?? "";
  let label = text.trim();
  while (label.startsWith("@")) label = label.slice(1);
  label = label.trim();
  const attrs: Obj = { id };
  if (label !== "") put(attrs, "label", label);
  return { attrs, type: "mention" };
}

/** The person a `person:<uuid>` link mark names. */
function personLink(mark: Value): string | null {
  if (asStr(get(mark, "type")) !== "link") return null;
  const href = asStr(get(get(mark, "attrs"), "href"));
  if (href === undefined) return null;
  const t = href.trim();
  if (!t.startsWith("person:")) return null;
  return uuidOf(t.slice("person:".length));
}

/** A v0.1 attachment id in `url`, the whole of `/api/v1/docs/attachments/{id}`. */
export function v1Attachment(url: string): string | null {
  if (!url.startsWith(V1_ATTACHMENT)) return null;
  return uuidOf(url.slice(V1_ATTACHMENT.length));
}

function linkMark(mark: Value): Value {
  const out = clone(mark);
  if (asStr(get(mark, "type")) !== "link") return out;
  const attrs = get(out, "attrs");
  if (!isObj(attrs)) return out;
  for (const k of Object.keys(attrs)) {
    if (k !== "href") serde.remove(attrs, k);
  }
  const href = asStr(get(attrs, "href"));
  const id = href === undefined ? null : v1Attachment(href);
  if (id !== null) {
    put(attrs, "href", `${V1_ATTACHMENT}${id}/content`);
  }
  return out;
}

function image(node: Obj, files: Map<string, string>): void {
  const attrs = get(node, "attrs");
  if (!isObj(attrs)) return;
  const title = serde.remove(attrs, "title");
  serde.remove(attrs, "height");
  const alt = get(attrs, "alt");
  if ((alt === undefined || alt === null) && typeof title === "string") {
    put(attrs, "alt", title);
  }
  const src = asStr(get(attrs, "src"));
  const id = src === undefined ? null : v1Attachment(src);
  if (id !== null) {
    const file = files.get(id);
    if (file !== undefined) {
      put(attrs, "src", null);
      put(attrs, "attachmentId", id);
      put(attrs, "blobId", file);
    }
  }
  // The attrs map is a `BTreeMap`: inserted keys take their sorted place.
  put(node, "attrs", sortedObj(attrs));
}

/**
 * A v0.1 comment body (Markdown) with each `[@Name](person:<uuid>)` link rewritten.
 * The result uses `@[Name](person:<uuid>)`, the form the v0.2 Markdown reader takes as a mention.
 */
export function commentMarkdown(body: string): string {
  let out = "";
  let rest = body;
  for (;;) {
    const at = rest.indexOf("[@");
    if (at < 0) break;
    out += rest.slice(0, at);
    const from = rest.slice(at);
    const link = linkMention(from);
    if (link !== null) {
      const [name, id, len] = link;
      out += `@[${name}](person:${id})`;
      rest = from.slice(len);
    } else {
      out += "[@";
      rest = from.slice(2);
    }
  }
  return out + rest;
}

// `[@Name](person:<uuid>)` at the start of `s`: the name, the id and the length of the link (UTF-16 units).
function linkMention(s: string): [string, string, number] | null {
  if (!s.startsWith("[@")) return null;
  const inner = s.slice(2);
  const close = inner.indexOf("](person:");
  if (close < 0) return null;
  const name = inner.slice(0, close);
  if (name === "" || name.includes("[") || name.includes("]") || name.includes("\n")) return null;
  const after = inner.slice(close + "](person:".length);
  const end = after.indexOf(")");
  if (end < 0) return null;
  const id = uuidOf(after.slice(0, end));
  if (id === null) return null;
  return [name, id, "[@".length + close + "](person:".length + end + 1];
}


/** `serde_json::from_value::<Node>(v).ok()`, both the map and the sequence forms serde accepts for a struct. */
export function nodeFromValue(v: Value): Node | null {
  try {
    return deNode(v);
  } catch (error) {
    if (error === DE) return null;
    throw error;
  }
}

const DE = Symbol("de");

function deFields(v: Value, names: readonly string[]): (Value | undefined)[] {
  if (isObj(v)) return names.map((n) => get(v, n));
  if (Array.isArray(v)) {
    if (v.length === 0 || v.length > names.length) throw DE;
    return names.map((_, i) => v[i]);
  }
  throw DE;
}

function deMap(v: Value | undefined): Obj {
  if (v === undefined) return {};
  if (!isObj(v)) throw DE;
  return clone(v);
}

function deSeq<T>(v: Value | undefined, item: (x: Value) => T): T[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw DE;
  return v.map(item);
}

function deNode(v: Value): Node {
  const [type, attrs, content, marks, text] = deFields(v, ["type", "attrs", "content", "marks", "text"]);
  if (typeof type !== "string") throw DE;
  if (text !== undefined && text !== null && typeof text !== "string") throw DE;
  return new Node(
    type,
    deMap(attrs) as never,
    deSeq(content, deNode),
    deSeq(marks, deMark),
    typeof text === "string" ? text : undefined,
  );
}

function deMark(v: Value): Mark {
  const [type, attrs] = deFields(v, ["type", "attrs"]);
  if (typeof type !== "string") throw DE;
  return new Mark(type, deMap(attrs) as never);
}
