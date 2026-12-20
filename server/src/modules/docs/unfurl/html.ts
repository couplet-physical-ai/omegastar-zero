/**
 * What a preview reads from a page's head: `<title>`, the description and Open Graph `<meta>` tags. A small scanner
 * reads the head text and stops at the body. Nothing is executed, nothing else is kept.
 */

import { DecodingMode, HtmlEntityDecoder } from "entities/decode";

/** Characters kept of a title, a site name and a summary. */
export const TITLE_CHARS = 200;
export const SUMMARY_CHARS = 300;

/** Characters kept of a declared image, icon or canonical URL. */
export const URL_CHARS = 2048;
const IMAGE_KEYS = [
  "og:image:secure_url",
  "og:image",
  "og:image:url",
  "twitter:image",
  "twitter:image:src",
] as const;

/** A `<link rel="… icon …">`. */
export interface Icon {
  /** The rel tokens, lower-cased */
  rel: string[];
  href: string;
  sizes: string;
  /** The declared type, lower-cased */
  kind: string;
}

/** The fields a preview takes from a head. */
export interface Head {
  title: string | null;
  description: string | null;
  site_name: string | null;
  og_type: string | null;
  canonical: string | null;
  /** The declared preview image, not yet resolved or checked */
  image: string | null;
  image_width: string | null;
  image_height: string | null;
  /** Icons in document order */
  icons: Icon[];
}

export const Head = {
  /** `Head::default()`. */
  default(): Head {
    return {
      title: null,
      description: null,
      site_name: null,
      og_type: null,
      canonical: null,
      image: null,
      image_width: null,
      image_height: null,
      icons: [],
    };
  },
};

// Whitespace is Unicode White_Space, as Rust's `char::is_whitespace` reads it: U+0085 is a space and U+FEFF is not.
// Controls use Unicode category Cc. ASCII case folding maps A-Z only.

const CONTROL = /^\p{Cc}$/u;
// Unicode White_Space, written out: a property class is slower on a long head.
const WS = "\\t-\\r \\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
const WHITE_SPACE = new RegExp(`^[${WS}]$`);
const LEADING_SPACE = new RegExp(`^[${WS}]+`);
const SPACE_RUN = new RegExp(`[${WS}]+`);
const GAP_START = new RegExp(`^[${WS}/]+`);
const NAME_END = new RegExp(`[${WS}=/]`);
const VALUE_END = new RegExp(`[${WS}]`);
const encoder = new TextEncoder();
// `String::from_utf8_lossy`: maximal-subpart replacement, and a leading BOM is kept.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** `char::is_control` for one code point. */
export function isControl(c: string): boolean {
  return CONTROL.test(c);
}

/** `str::to_ascii_lowercase`. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** `str::parse::<u32>()` and `u32::from_str_radix`: an optional `+`, then digits of `radix`, at most `u32::MAX`. */
export function parseU32(s: string, radix = 10): number | null {
  const digits = s.startsWith("+") ? s.slice(1) : s;
  const pattern = radix === 16 ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/;
  if (!pattern.test(digits)) return null;
  const n = Number.parseInt(digits, radix);
  return n <= 0xffff_ffff ? n : null;
}

// `str::trim_start`.
function trimStart(s: string): string {
  return s.replace(LEADING_SPACE, "");
}

// `str::split_whitespace`.
function splitWhitespace(s: string): string[] {
  return s.split(SPACE_RUN).filter((w) => w !== "");
}

/** True when the bytes from `from` on hold `</head>` or `<body` (any case): the head is over. */
export function headEnded(body: Uint8Array, from: number): boolean {
  // Latin-1 keeps one character per byte, so the ASCII match is exact.
  const tail = Buffer.from(body.buffer, body.byteOffset, body.length).toString("latin1", Math.min(from, body.length));
  return /<\/head|<body/i.test(tail);
}

// Sticky patterns for the end of a tag. Spaces and slashes come before an attribute.
// A name stops at a space, `=`, `/` or `>`, and a bare value stops at a space or `>`.
const GAP = new RegExp(`[${WS}/]*`, "y");
const NAME = new RegExp(`[^${WS}=/>]*`, "y");
const SPACES = new RegExp(`[${WS}]*`, "y");
const BARE = new RegExp(`[^${WS}>]*`, "y");

function skip(pattern: RegExp, s: string, at: number): number {
  pattern.lastIndex = at;
  pattern.exec(s);
  return pattern.lastIndex;
}

// The `>` that ends the tag whose attributes start at `at`: the first one outside a quoted value.
// It reads the attributes as `attributes` does. Null when a quote never closes or no `>` follows.
function quotedEnd(s: string, at: number): number | null {
  let p = at;
  for (;;) {
    p = skip(GAP, s, p);
    if (p >= s.length) return null;
    if (s[p] === ">") return p;
    p = skip(SPACES, s, skip(NAME, s, p));
    if (s[p] !== "=") continue;
    p = skip(SPACES, s, p + 1);
    const quote = s[p];
    if (quote === '"' || quote === "'") {
      const close = s.indexOf(quote, p + 1);
      if (close < 0) return null;
      p = close + 1;
    } else {
      p = skip(BARE, s, p);
    }
  }
}

/** The head fields of `body` (read as UTF-8, invalid bytes replaced). */
export function head(body: Uint8Array): Head {
  const text = decoder.decode(body);
  const metas = new Map<string, string>();
  let title: string | null = null;
  let canonical: string | null = null;
  const icons: Icon[] = [];
  let rest = text;
  // A `>` inside a quoted value stays in the value. After a quote that never closes, every tag ends at its first `>`,
  // so each byte is read a bounded number of times.
  let quotes = true;
  for (;;) {
    const open = rest.indexOf("<");
    if (open < 0) break;
    const after = rest.slice(open + 1);
    const first = after.indexOf(">");
    if (first < 0) break;
    const name = asciiLower(/^[A-Za-z0-9/]*/.exec(after)?.[0] ?? "");
    let close = first;
    if (quotes) {
      const quoted = quotedEnd(after, name.length);
      if (quoted === null) quotes = false;
      else close = quoted;
    }
    const tag = after.slice(0, close);
    rest = after.slice(close + 1);
    if (name === "meta") {
      const attrs = attributes(tag.slice(name.length));
      const key = attrs.get("property") ?? attrs.get("name");
      const content = attrs.get("content");
      if (key !== undefined && content !== undefined) {
        const lowered = asciiLower(key);
        if (!metas.has(lowered)) metas.set(lowered, content);
      }
    } else if (name === "link") {
      const attrs = attributes(tag.slice(name.length));
      const relAttr = attrs.get("rel");
      const rel = relAttr === undefined ? "" : asciiLower(relAttr);
      if (rel === "canonical" && canonical === null) {
        canonical = attrs.get("href") ?? null;
      }
      const found = icon(rel, attrs);
      if (found !== null) icons.push(found);
    } else if (name === "title" && title === null) {
      const at = rest.search(/<\/title/i);
      title = rest.slice(0, at < 0 ? rest.length : at);
    } else if (name === "/head" || name === "body") {
      break;
    }
  }
  const pick = (keys: readonly string[], chars: number): string | null => {
    for (const key of keys) {
      const value = metas.get(key);
      if (value !== undefined) {
        const clipped = clip(decode(value), chars);
        return clipped === "" ? null : clipped;
      }
    }
    return null;
  };
  const titleTag = (): string | null => {
    if (title === null) return null;
    const t = clip(decode(title), TITLE_CHARS);
    return t === "" ? null : t;
  };
  return {
    title: pick(["og:title", "twitter:title"], TITLE_CHARS) ?? titleTag(),
    description: pick(["og:description", "description", "twitter:description"], SUMMARY_CHARS),
    site_name: pick(["og:site_name"], TITLE_CHARS),
    og_type: pick(["og:type"], TITLE_CHARS),
    canonical: pick(["og:url"], URL_CHARS) ?? canonical,
    image: pick(IMAGE_KEYS, URL_CHARS),
    image_width: pick(["og:image:width"], 16),
    image_height: pick(["og:image:height"], 16),
    icons,
  };
}

// An icon link: a rel naming `icon` (`icon`, `shortcut icon`, `apple-touch-icon…`) and an href.
function icon(rel: string, attrs: Map<string, string>): Icon | null {
  const tokens = splitWhitespace(rel);
  if (!tokens.some((t) => t === "icon" || t.startsWith("apple-touch-icon"))) {
    return null;
  }
  const rawHref = attrs.get("href");
  if (rawHref === undefined) return null;
  const href = clip(decode(rawHref), URL_CHARS);
  if (href === "") return null;
  const attr = (name: string): string => {
    const v = attrs.get(name);
    return v === undefined ? "" : asciiLower(v);
  };
  return { rel: tokens, href, sizes: attr("sizes"), kind: attr("type") };
}

// `name="value"`, `name='value'` and `name=value` pairs after the tag name, names lower-cased.
function attributes(tag: string): Map<string, string> {
  const out = new Map<string, string>();
  const put = (name: string, value: string): void => {
    const key = asciiLower(name);
    if (!out.has(key)) out.set(key, value);
  };
  let rest = tag;
  for (;;) {
    rest = rest.replace(GAP_START, "");
    if (rest === "") return out;
    const found = rest.search(NAME_END);
    const nameEnd = found < 0 ? rest.length : found;
    const name = rest.slice(0, nameEnd);
    const after = trimStart(rest.slice(nameEnd));
    if (!after.startsWith("=")) {
      rest = after;
      put(name, "");
      continue;
    }
    const valuePart = trimStart(after.slice(1));
    const first = valuePart.charAt(0);
    let value: string;
    let next: string;
    if (first === '"' || first === "'") {
      const inner = valuePart.slice(1);
      const at = inner.indexOf(first);
      const end = at < 0 ? inner.length : at;
      value = inner.slice(0, end);
      next = inner.slice(end + 1);
    } else {
      const at = valuePart.search(VALUE_END);
      const end = at < 0 ? valuePart.length : at;
      value = valuePart.slice(0, end);
      next = valuePart.slice(end);
    }
    put(name, value);
    rest = next;
  }
}

// The longest named reference is 31 characters. A `;` is looked for only this far, so a long value is read once.
const NAME_REACH = 34;

// Character references: numeric ones as Rust reads them, and the HTML named references that end with `;`. Anything
// else stays as written.
function decode(s: string): string {
  let out = "";
  // `s` before `done` is in `out`.
  let done = 0;
  let amp = s.indexOf("&");
  while (amp >= 0) {
    const semi = s.slice(amp, amp + NAME_REACH).indexOf(";");
    const near = semi >= 0 && encoder.encode(s.slice(amp, amp + semi)).length < 12;
    const c = semi < 0 ? null : reference(s.slice(amp + 1, amp + semi), near);
    if (c === null) {
      amp = s.indexOf("&", amp + 1);
    } else {
      out += s.slice(done, amp) + c;
      done = amp + semi + 1;
      amp = s.indexOf("&", done);
    }
  }
  return out + s.slice(done);
}

// `near` holds when the `;` is in the first 12 bytes. Rust looks no further, so a numeric reference needs it.
function reference(name: string, near: boolean): string | null {
  let code: number | null | undefined;
  if (name.startsWith("#x") || name.startsWith("#X")) {
    code = parseU32(name.slice(2), 16);
  } else if (name.startsWith("#")) {
    code = parseU32(name.slice(1), 10);
  }
  if (code !== undefined) {
    // `char::from_u32` refuses surrogates and values past U+10FFFF.
    if (!near || code === null || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
    const c = String.fromCodePoint(code);
    return isControl(c) ? null : c;
  }
  switch (name) {
    case "amp":
      return "&";
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "quot":
      return '"';
    case "apos":
      return "'";
    case "nbsp":
      return " ";
    default:
      return named(name);
  }
}

const UNITS: number[] = [];
// The decoder emits each UTF-16 code unit of a replacement as its own callback.
const ENTITY = new HtmlEntityDecoder((unit) => {
  UNITS.push(unit);
});

// The HTML named reference written `&name;`, or null.
function named(name: string): string | null {
  if (!/^[A-Za-z0-9]{1,32}$/.test(name)) return null;
  UNITS.length = 0;
  ENTITY.startEntity(DecodingMode.Strict);
  let consumed = ENTITY.write(`${name};`, 0);
  if (consumed < 0) consumed = ENTITY.end();
  // The count includes the `&`. A match on a shorter prefix of the name is not this reference.
  if (consumed !== name.length + 2 || UNITS.length === 0) return null;
  return String.fromCharCode(...UNITS);
}

/** `s` on one line (whitespace runs become one space, control characters dropped), at most `chars` characters. */
export function clip(s: string, chars: number): string {
  // Read only through the cutoff. A page's full text can be megabytes, which would stall the event loop.
  const kept: string[] = [];
  let more = false;
  let inWord = false;
  let separate = false;
  const push = (c: string): boolean => {
    if (kept.length < chars) {
      kept.push(c);
      return true;
    }
    more = true;
    return false;
  };
  for (const c of s) {
    if (WHITE_SPACE.test(c)) {
      if (inWord) {
        inWord = false;
        separate = true;
      }
      continue;
    }
    if (!inWord) {
      inWord = true;
      if (separate && !push(" ")) break;
      separate = false;
    }
    if (!isControl(c) && !push(c)) break;
  }
  if (!more) return kept.join("");
  return `${kept.slice(0, Math.max(0, chars - 1)).join("")}…`;
}
