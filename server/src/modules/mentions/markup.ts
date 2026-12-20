// The mention markup of `contract/mentions.md`: `@[Label](kind:id)`,
// or `[@Label](kind:id)` as a rich text's Markdown export writes it.
// In a label `\` escapes the next character.

import { F64, parseUuid as coreParseUuid } from "../../core/index.ts";

/** The kind every module knows: a person in the directory. */
export const PERSON = "person";

/** One mention in a text, from UTF-8 byte `start` up to `end` of the markup. */
export interface Mention {
  kind: string;
  id: string;
  label: string;
  start: number;
  end: number;
}

/** Rust's `char::is_whitespace` (Unicode White_Space), which `str::split_whitespace` and `str::trim` use. */

/** Rust's `str::split_whitespace`. */
export function splitWhitespace(text: string): string[] {
  return text.split(/\s+/u).filter((word) => word !== "");
}

/** The stored form of one mention; the label is put on one line and escaped. */
export function markup(kind: string, id: string, label: string): string {
  const escaped = splitWhitespace(label)
    .map((word) => word.replace(/[\\\]]/g, (character) => `\\${character}`))
    .join(" ");
  return `@[${escaped}](${kind}:${id})`;
}

/** A mention with its UTF-16 positions in the text, `from` and `to`, beside the UTF-8 ones. */
interface Found extends Mention {
  from: number;
  to: number;
}

const encoder = new TextEncoder();

function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

function scan(text: string): Found[] {
  const found: Found[] = [];
  let done = 0;
  // UTF-8 bytes before `counted`, to turn UTF-16 positions into the byte offsets the contract uses.
  let counted = 0;
  let bytes = 0;
  const byteAt = (index: number): number => {
    bytes += utf8Length(text.slice(counted, index));
    counted = index;
    return bytes;
  };
  for (let open = text.indexOf("["); open !== -1; open = text.indexOf("[", open + 1)) {
    let mention: Omit<Found, "start" | "end"> | undefined;
    if (open >= 1 && open - 1 >= done && text[open - 1] === "@") {
      mention = mentionAt(text, open - 1, open + 1);
    }
    if (mention === undefined && open >= done && text[open + 1] === "@") {
      mention = mentionAt(text, open, open + 2);
    }
    if (mention !== undefined) {
      done = mention.to;
      const start = byteAt(mention.from);
      const end = byteAt(mention.to);
      found.push({ ...mention, start, end });
    }
  }
  return found;
}

/** Every mention in `text`, in order. */
export function parse(text: string): Mention[] {
  return scan(text).map(({ kind, id, label, start, end }) => ({ kind, id, label, start, end }));
}

const KIND = /^[a-z][a-z0-9_-]*$/;
const ID = /^[A-Za-z0-9-]+$/;

/** The mention whose label starts at `label` and whose markup starts at `start`. */
function mentionAt(text: string, start: number, label: number): Omit<Found, "start" | "end"> | undefined {
  const read = readLabel(text, label);
  if (read === undefined) {
    return undefined;
  }
  const [close, labelText] = read;
  if (text[close + 1] !== "(") {
    return undefined;
  }
  const rest = text.slice(close + 2);
  const shut = rest.indexOf(")");
  if (shut === -1) {
    return undefined;
  }
  const target = rest.slice(0, shut);
  const colon = target.indexOf(":");
  if (colon === -1) {
    return undefined;
  }
  const kind = target.slice(0, colon);
  const id = target.slice(colon + 1);
  if (!KIND.test(kind) || !ID.test(id)) {
    return undefined;
  }
  return { kind, id, label: labelText, from: start, to: close + 2 + target.length + 1 };
}

/** The unescaped label from `from` to its closing `]`, and where that `]` is. */
function readLabel(text: string, from: number): [number, string] | undefined {
  let label = "";
  for (let at = from; at < text.length; at += 1) {
    const character = text[at];
    if (character === "]" && label !== "") {
      return [at, label];
    }
    if (character === "\\") {
      at += 1;
      const escaped = text[at];
      if (escaped === undefined || escaped === "\n") {
        return undefined;
      }
      label += escaped;
    } else if (character === "]" || character === "\n") {
      return undefined;
    } else {
      label += character;
    }
  }
  return undefined;
}

function replace(text: string, using: (mention: Mention) => string): string {
  let shown = "";
  let last = 0;
  for (const mention of scan(text)) {
    shown += text.slice(last, mention.from);
    shown += using(mention);
    last = mention.to;
  }
  return shown + text.slice(last);
}

/** `text` as people read it, each mention shown as `@Label`. */
export function plain(text: string): string {
  return replace(text, (mention) => `@${mention.label}`);
}

/** `text` without its mentions, for readers that look for `@name` in the rest. */
export function withoutMentions(text: string): string {
  return replace(text, () => "");
}

/**
 * Rust's `Uuid::from_str` (core's `parseUuid`): simple, hyphenated, `{braced}` or `urn:uuid:` forms, any case.
 * The UUID in its hyphenated lowercase form, or `undefined` when `text` is not one.
 */
export function parseUuid(text: string): string | undefined {
  const parsed = coreParseUuid(text);
  return typeof parsed === "string" ? parsed : undefined;
}

/** The people `text` mentions, each once, in the order they first appear (lowercase hyphenated UUIDs). */
export function people(text: string): string[] {
  const found: string[] = [];
  for (const mention of scan(text)) {
    if (mention.kind !== PERSON) {
      continue;
    }
    const id = parseUuid(mention.id);
    if (id !== undefined && !found.includes(id)) {
      found.push(id);
    }
  }
  return found;
}

/** The person a `person:<id>` link points at. */
export function personOfHref(href: string): string | undefined {
  const trimmed = href.trim();
  if (!trimmed.startsWith("person:")) {
    return undefined;
  }
  return parseUuid(trimmed.slice("person:".length));
}

type JsonObject = Record<string, unknown>;

/** serde_json's `Value::get(&str)`: a field of an object, nothing for any other value. */
function field(value: unknown, key: string): unknown {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, key)) {
    return (value as JsonObject)[key];
  }
  return undefined;
}

function personLink(node: unknown): string | undefined {
  const marks = field(node, "marks");
  if (!Array.isArray(marks)) {
    return undefined;
  }
  for (const mark of marks) {
    if (field(mark, "type") !== "link") {
      continue;
    }
    const href = field(field(mark, "attrs"), "href");
    const id = typeof href === "string" ? personOfHref(href) : undefined;
    if (id !== undefined) {
      return id;
    }
  }
  return undefined;
}

/** The people a rich-text document (ProseMirror JSON) links as `person:<id>`, each once, in reading order. */
export function linkedPeople(document: unknown): string[] {
  const found: string[] = [];
  const visit = (node: unknown): void => {
    const id = personLink(node);
    if (id !== undefined && !found.includes(id)) {
      found.push(id);
    }
    const content = field(node, "content");
    if (Array.isArray(content)) {
      for (const child of content) {
        visit(child);
      }
    }
  };
  visit(document);
  return found;
}

/** `document` without the text of its person links, for readers that look for `@name` in the rest. */
export function withoutLinkedPeople(document: unknown): unknown {
  const strip = (node: unknown): void => {
    const content = field(node, "content");
    if (Array.isArray(content)) {
      const kept = content.filter((child) => personLink(child) === undefined);
      content.splice(0, content.length, ...kept);
      for (const child of content) {
        strip(child);
      }
    }
  };
  const copy: unknown = cloneJson(document);
  strip(copy);
  return copy;
}

/**
 * Copies JSON while preserving core's number markers.
 * Stored `1.0` values use `F64`, and big integers use raw JSON. Both are immutable and shared.
 * `structuredClone` would turn them into plain objects shaped like `{"value":1}`.
 */
function cloneJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(cloneJson);
  }
  if (value === null || typeof value !== "object" || value instanceof F64 || JSON.isRawJSON(value)) {
    return value;
  }
  const out: JsonObject = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = cloneJson(item);
  }
  return out;
}
