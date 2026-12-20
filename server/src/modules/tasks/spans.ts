// The task engine's mention markup, `<span data-type="kaneo-mention" data-id="<engine user id>">@Name</span>`.
// OMZ text holds `@[Name](person:<uuid>)`, read and written by the mentions module's `markup` as in every module.
// Both directions keep everything else as it is.

import { parseUuid as parseUuidOrError } from "../../core/index.ts";
import { markup } from "../mentions/index.ts";

const SPAN_OPEN = "<span";
const SPAN_CLOSE = "</span>";
const MENTION_TYPE = 'data-type="kaneo-mention"';
const ID_ATTRIBUTE = 'data-id="';

/** A mention span found in engine text. `len` counts string (UTF-16) units of the whole span. */
export interface Span {
  label: string;
  user: string;
  len: number;
}

/** Reads a `kaneo-mention` span at the start of `text`. */
export function spanAt(text: string): Span | null {
  if (!text.startsWith(SPAN_OPEN)) return null;
  const rest = text.slice(SPAN_OPEN.length);
  const openEnd = rest.indexOf(">");
  if (openEnd < 0) return null;
  const attributes = rest.slice(0, openEnd);
  if (!attributes.includes(MENTION_TYPE)) return null;
  const idAt = attributes.indexOf(ID_ATTRIBUTE);
  if (idAt < 0) return null;
  const idStart = idAt + ID_ATTRIBUTE.length;
  const idLen = attributes.slice(idStart).indexOf('"');
  if (idLen < 0) return null;
  const user = unescape(attributes.slice(idStart, idStart + idLen));
  const inner = rest.slice(openEnd + 1);
  const close = inner.indexOf(SPAN_CLOSE);
  if (close < 0) return null;
  const shown = unescape(inner.slice(0, close));
  const label = shown.startsWith("@") ? shown.slice(1) : shown;
  const len = SPAN_OPEN.length + openEnd + 1 + close + SPAN_CLOSE.length;
  return { label, user, len };
}

/** The engine's span for a mention of engine user `user` shown as `label`. */
export function span(label: string, user: string): string {
  return `<span ${MENTION_TYPE} ${ID_ATTRIBUTE}${escape(user)}">@${escape(label)}</span>`;
}

/** Rewrites OMZ person mentions for the engine. A person the engine does not know stays as markup. */
export function toEngine(text: string, userOf: (person: string) => string | null): string {
  const mentions = markup.parse(text);
  const slice = slicer(text, mentions);
  let out = "";
  let last = 0;
  for (const mention of mentions) {
    const person = mention.kind === markup.PERSON ? parseUuid(mention.id) : null;
    const user = person === null ? null : userOf(person);
    if (user !== null) {
      out += slice(last, mention.start);
      out += span(mention.label, user);
      last = mention.end;
    }
  }
  out += slice(last);
  return out;
}

/** Rewrites engine spans as OMZ markup. A user OMZ does not know becomes plain `@Label`. */
export function toOmz(text: string, personOf: (user: string) => string | null): string {
  let out = "";
  let rest = text;
  for (let next = rest.indexOf("<"); next >= 0; next = rest.indexOf("<")) {
    out += rest.slice(0, next);
    const tail = rest.slice(next);
    const found = spanAt(tail);
    let width: number;
    if (found !== null) {
      const person = personOf(found.user);
      out += person === null ? `@${found.label}` : markup.markup(markup.PERSON, person, found.label);
      width = found.len;
    } else {
      out += "<";
      width = 1;
    }
    rest = tail.slice(width);
  }
  return out + rest;
}

/** The engine users `text` mentions, each once, in order. */
export function engineUsers(text: string): string[] {
  const users: string[] = [];
  let rest = text;
  for (let at = rest.indexOf(SPAN_OPEN); at >= 0; at = rest.indexOf(SPAN_OPEN)) {
    const tail = rest.slice(at);
    const found = spanAt(tail);
    let step: number;
    if (found !== null) {
      if (!users.includes(found.user)) users.push(found.user);
      step = found.len;
    } else {
      step = SPAN_OPEN.length;
    }
    rest = tail.slice(step);
  }
  return users;
}

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

function unescape(text: string): string {
  return text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&amp;", "&");
}

function isMarkup(part: string): boolean {
  return (part.startsWith("@[") || part.startsWith("[@")) && part.endsWith(")");
}

/**
 * Slices `text` at the mention offsets returned by `markup.parse`.
 * The reference uses UTF-8 byte offsets, but this helper accepts byte or string-unit offsets.
 */
function slicer(text: string, mentions: readonly { start: number; end: number }[]): (from: number, to?: number) => string {
  const bytes = Buffer.from(text, "utf8");
  const units = (from: number, to?: number): string => text.slice(from, to);
  if (bytes.length === text.length) return units;
  if (mentions.every((mention) => isMarkup(text.slice(mention.start, mention.end)))) return units;
  return (from: number, to?: number): string => bytes.subarray(from, to).toString("utf8");
}

/** A uuid as the uuid crate parses it (hyphenated, simple, braced or urn), written lower-case and hyphenated. */
export function parseUuid(text: string): string | null {
  const parsed = parseUuidOrError(text);
  return typeof parsed === "string" ? parsed : null;
}
