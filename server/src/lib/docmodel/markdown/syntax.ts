// The directive grammar: `:::name{attrs}` fences, `::leaf[label]{attrs}`, `:inline[label]{attrs}`, block-id comments.
//
// Lengths returned here count UTF-16 units in the input string. Callers use them only to cut that same string.
// The attribute-list span limit is the exception: it counts bytes, up to `MAX_SPAN`.
//
// KEEP(H3 security): this pre-pass runs on the cmark port's events and byte offsets, so it stays with that port.
// A directive library would need micromark. Evidence: /data/omz/v03/libs/REPORT.md section 1.
import { isPersonId } from "../mentions.ts";
import { isWhitespace, trim, toAsciiLowercase, utf8Len } from "../rs.ts";
import * as emoji from "./emoji.ts";

/** `key=value` pairs in source order (values unescaped). */
export type Attrs = [string, string][];

/** A parsed directive: the schema node it builds, its `[label]` and its `{attrs}`. */
export class Dir {
  constructor(
    public kind: string = "",
    // oxlint-disable-next-line eslint/no-shadow -- the field is `label`, as in Rust
    public label: string | undefined = undefined,
    public attrs: Attrs = [],
  ) {}

  static default(): Dir {
    return new Dir();
  }

  clone(): Dir {
    return new Dir(
      this.kind,
      this.label,
      this.attrs.map(([k, v]) => [k, v]),
    );
  }

  eq(o: Dir): boolean {
    return this.kind === o.kind && this.label === o.label && attrsEq(this.attrs, o.attrs);
  }
}

/** A block-id comment: `<!-- b:ID b:ID2 key=value -->`. */
export class Carrier {
  constructor(
    public ids: string[] = [],
    public attrs: Attrs = [],
  ) {}

  static default(): Carrier {
    return new Carrier();
  }

  clone(): Carrier {
    return new Carrier(
      [...this.ids],
      this.attrs.map(([k, v]) => [k, v]),
    );
  }

  eq(o: Carrier): boolean {
    return (
      this.ids.length === o.ids.length && this.ids.every((x, i) => x === o.ids[i]) && attrsEq(this.attrs, o.attrs)
    );
  }
}

function attrsEq(a: Attrs, b: Attrs): boolean {
  return a.length === b.length && a.every(([k, v], i) => b[i]?.[0] === k && b[i]?.[1] === v);
}

/** A directive table: (directive name, schema node). */
export type Table = readonly (readonly [string, string])[];

/** Container directive names → schema node. */
export const CONTAINERS: Table = [
  ["panel", "panel"],
  ["expand", "expand"],
  ["columns", "columns"],
  ["column", "column"],
  ["decisions", "decisionList"],
  ["table", "table"],
  ["th", "tableHeader"],
  ["td", "tableCell"],
];

/** Leaf directive names → schema node (`::tr` starts a table row). */
export const LEAVES: Table = [
  ["toc", "toc"],
  ["children", "childPages"],
  ["include", "include"],
  ["embed", "embed"],
  ["card", "linkCard"],
  ["file", "file"],
  ["image", "image"],
  ["tr", "tableRow"],
];

/** Inline directive names → schema node. */
export const INLINES: Table = [
  ["mention", "mention"],
  ["page", "pageLink"],
  ["date", "date"],
  ["status", "status"],
  ["emoji", "emoji"],
  ["entity", "entityLink"],
  ["math", "math"],
];

/** Attribute keys a block-id comment may carry. */
export const CARRIER_KEYS: readonly string[] = [
  "align",
  "indent",
  "title",
  "wrap",
  "lineNumbers",
  "numbered",
  "layout",
  "type",
];

/** The most characters a label, a quoted value or an attribute list may span (keeps scanning linear). */
export const MAX_SPAN = 4096;

function lookup(table: Table, name: string): string | undefined {
  return table.find(([n]) => n === name)?.[1];
}

/** The directive name for schema node `kind` in `table` (the reverse of `lookup`). */
export function nameOf(table: Table, kind: string): string | undefined {
  return table.find(([, k]) => k === kind)?.[0];
}

/** `s.trim().is_empty()`. */
function blank(s: string): boolean {
  return trim(s) === "";
}

/** The code point at `i` as a string (one or two units; a lone surrogate is one unit). */
function charAt(s: string, i: number): string {
  return String.fromCodePoint(s.codePointAt(i) as number);
}

/** ASCII alphanumeric or `-` (a directive name byte). */
function nameByte(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x2d;
}

/**
 * A container fence line: a `Dir` opens, `null` closes (`:::`), `undefined` is not a fence (Rust
 * `Option<Option<Dir>>`: `Some(Some(dir))`, `Some(None)`, `None`).
 */
export function fence(line: string): Dir | null | undefined {
  let colons = 0;
  while (colons < line.length && line.charCodeAt(colons) === 0x3a) colons++;
  if (colons < 3) return undefined;
  const rest = line.slice(colons);
  if (blank(rest)) return null;
  const found = named(rest, CONTAINERS, "Refused");
  if (found === undefined) return undefined;
  const [dir, used] = found;
  return blank(rest.slice(used)) ? dir : undefined;
}

/** A leaf directive line: `::name[label]{attrs}` alone on its line. */
export function leaf(line: string): Dir | undefined {
  if (!line.startsWith("::")) return undefined;
  const rest = line.slice(2);
  if (rest.startsWith(":")) return undefined;
  const found = named(rest, LEAVES, "Allowed");
  if (found === undefined) return undefined;
  const [dir, used] = found;
  return blank(rest.slice(used)) ? dir : undefined;
}

/** Whether known `:shortcode:`s count as inline directives. */
export type Shortcodes = "Known" | "Off";
export const Shortcodes = {
  Known: "Known",
  Off: "Off",
  from(b: boolean): Shortcodes {
    return b ? "Known" : "Off";
  },
} as const;

/**
 * A person mention link at the start of `s`, `@[Label](person:<uuid>)` or the rich-text export's
 * `[@Label](person:<uuid>)`; returns the `mention` it builds and its length. Other kinds stay text.
 */
export function mentionLink(s: string): [Dir, number] | undefined {
  if (!s.startsWith("@[") && !s.startsWith("[@")) return undefined;
  const rest = s.slice(2);
  const labelParts: string[] = [];
  let escaped = false;
  let close: number | undefined;
  for (let i = 0; i < rest.length; ) {
    const c = charAt(rest, i);
    if (c === "\n" || c === "\r") return undefined;
    if (!escaped && c === "\\") escaped = true;
    else if (!escaped && c === "]") {
      close = i;
      break;
    } else {
      escaped = false;
      labelParts.push(c);
    }
    i += c.length;
  }
  if (close === undefined) return undefined;
  const after = rest.slice(close + 1);
  if (!after.startsWith("(person:")) return undefined;
  const target = after.slice("(person:".length);
  let idLen = 0;
  while (idLen < target.length && nameByte(target.charCodeAt(idLen))) idLen++;
  const id = toAsciiLowercase(target.slice(0, idLen));
  if (!target.startsWith(")", idLen)) return undefined;
  const text = labelParts.join("");
  if (blank(text) || !isPersonId(id)) return undefined;
  const used = 2 + close + 1 + "(person:".length + idLen + 1;
  return [new Dir("mention", text, [["id", id]]), used];
}

/** An inline directive (or, when `shortcodes`, a known `:shortcode:`) at the start of `s`; returns its length. */
export function inline(s: string, shortcodes: Shortcodes): [Dir, number] | undefined {
  if (!s.startsWith(":")) return undefined;
  const rest = s.slice(1);
  const found = shortcodes === "Known" ? shortcode(rest) : undefined;
  if (found !== undefined) return found;
  const n = named(rest, INLINES, "Allowed");
  if (n === undefined) return undefined;
  const [dir, used] = n;
  const bare = dir.label === undefined && dir.attrs.length === 0 && !rest.slice(0, used).endsWith("}");
  return bare ? undefined : [dir, used + 1];
}

function shortcode(rest: string): [Dir, number] | undefined {
  const found = emoji.shortcodeAt(rest);
  if (found === undefined) return undefined;
  const [name, ch] = found;
  return [new Dir("emoji", ch, [["name", name]]), name.length + 2];
}

/** Whether a directive may carry a `[label]`. */
type Label = "Allowed" | "Refused";

/** `name[label]{attrs}` with `name` in `table`; the label is only accepted when `labelled`. */
function named(s: string, table: Table, labelled: Label): [Dir, number] | undefined {
  let len = 0;
  while (len < s.length && nameByte(s.charCodeAt(len))) len++;
  const kind = lookup(table, s.slice(0, len));
  if (kind === undefined) return undefined;
  const dir = new Dir(kind);
  let pos = len;
  if (labelled === "Allowed" && s.startsWith("[", pos)) {
    const l = label(s.slice(pos));
    if (l === undefined) return undefined;
    dir.label = l[0];
    pos += l[1];
  }
  if (s.startsWith("{", pos)) {
    const lx = new Lexer(s, pos + 1);
    const attrs = lx.attrs("}");
    if (attrs === undefined) return undefined;
    dir.attrs = attrs;
    pos = lx.pos;
  }
  return [dir, pos];
}

/**
 * The chars of `s` after its first one, at most `MAX_SPAN` (Rust `s.char_indices().skip(1).take(MAX_SPAN)`), as
 * `[unit offset, char]`.
 */
class Chars {
  private i: number;
  private taken = 0;

  constructor(
    private readonly s: string,
    from: number,
  ) {
    this.i = from < s.length ? from + charAt(s, from).length : from;
  }

  next(): [number, string] | undefined {
    if (this.taken >= MAX_SPAN || this.i >= this.s.length) return undefined;
    const at = this.i;
    const c = charAt(this.s, at);
    this.i += c.length;
    this.taken++;
    return [at, c];
  }
}

/** `[label]` with balanced brackets and backslash escapes; returns the unescaped label and the units used. */
export function label(s: string): [string, number] | undefined {
  const out: string[] = [];
  let depth = 0;
  const chars = new Chars(s, 0);
  for (let e = chars.next(); e !== undefined; e = chars.next()) {
    const [i, c] = e;
    if (c === "\\") {
      const n = chars.next();
      if (n !== undefined) out.push(unescape(n[1]));
    } else if (c === "[") {
      depth++;
      out.push(c);
    } else if (c === "]" && depth === 0) {
      return [out.join(""), i + 1];
    } else if (c === "]") {
      depth--;
      out.push(c);
    } else if (c === "\n") {
      return undefined;
    } else {
      out.push(c);
    }
  }
  return undefined;
}

/** A block-id comment at the start of `s`; returns it and its length. Other comments are not carriers. */
export function carrier(s: string): [Carrier, number] | undefined {
  if (!s.startsWith("<!--")) return undefined;
  const lx = new Lexer(s.slice(4), 0);
  const attrs = lx.attrs("-->");
  if (attrs === undefined) return undefined;
  const c = new Carrier();
  for (const [k, v] of attrs) {
    if (k.startsWith("b:")) c.ids.push(k.slice(2));
    else if (CARRIER_KEYS.includes(k) && v !== "") c.attrs.push([k, v]);
    else return undefined;
  }
  const empty = c.ids.length === 0 && c.attrs.length === 0;
  return empty ? undefined : [c, lx.pos + 4];
}

/** What a bare word is: a key also stops at `=`. */
type Word = "Key" | "Value";

class Lexer {
  /** The position in UTF-16 units. */
  pos: number;
  /** The same position in UTF-8 bytes (the span limit counts bytes). */
  private posB: number;

  constructor(
    private readonly s: string,
    pos: number,
  ) {
    this.pos = pos;
    this.posB = utf8Len(s.slice(0, pos));
  }

  private advance(n: number): void {
    const end = this.pos + n;
    this.posB += end <= this.s.length ? utf8Len(this.s.slice(this.pos, end)) : n;
    this.pos = end;
  }

  /** `key=value` tokens up to `end`; `undefined` when `end` never comes or a line ends first. */
  attrs(end: string): Attrs | undefined {
    const out: Attrs = [];
    const limit = this.posB + MAX_SPAN;
    for (;;) {
      this.skipSpace();
      if (this.posB > limit) return undefined;
      if (this.pos > this.s.length) return undefined;
      if (this.s.startsWith(end, this.pos)) {
        this.advance(end.length);
        return out;
      }
      if (this.pos >= this.s.length || this.s.charCodeAt(this.pos) === 0x0a) return undefined;
      const p = this.pair(end);
      if (p === undefined) return undefined;
      if (p !== null) out.push(p);
    }
  }

  /** `undefined`: no match; `null`: a match without a value; else the pair. */
  private pair(end: string): [string, string] | null | undefined {
    const key = this.token(end, "Key");
    if (this.s.startsWith("=", this.pos)) {
      this.advance(1);
      let value: string;
      if (this.s.startsWith('"', this.pos)) {
        const q = this.quoted();
        if (q === undefined) return undefined;
        value = q;
      } else {
        value = this.token(end, "Value");
      }
      return [key, value];
    }
    if (key === "") {
      this.advance(this.pos < this.s.length ? charAt(this.s, this.pos).length : 1);
      return null;
    }
    return [key, "true"];
  }

  /** A bare word; keys also stop at `=`. */
  private token(end: string, key: Word): string {
    const s = this.s;
    const start = this.pos;
    let len = s.length - start;
    let i = start;
    for (let n = 0; n < MAX_SPAN && i < s.length; n++) {
      const c = charAt(s, i);
      if (isWhitespace(c) || (key === "Key" && c === "=") || c === '"' || s.startsWith(end, i)) {
        len = i - start;
        break;
      }
      i += c.length;
    }
    this.advance(len);
    return s.slice(start, start + len);
  }

  private quoted(): string | undefined {
    const out: string[] = [];
    const chars = new Chars(this.s, this.pos);
    for (let e = chars.next(); e !== undefined; e = chars.next()) {
      const [i, c] = e;
      if (c === "\\") {
        const n = chars.next();
        if (n !== undefined) out.push(unescape(n[1]));
      } else if (c === '"') {
        this.advance(i + 1 - this.pos);
        return out.join("");
      } else if (c === "\n") {
        return undefined;
      } else {
        out.push(c);
      }
    }
    return undefined;
  }

  private skipSpace(): void {
    let n = 0;
    while (this.pos + n < this.s.length) {
      const c = this.s.charCodeAt(this.pos + n);
      if (c !== 0x20 && c !== 0x09) break;
      n++;
    }
    this.advance(n);
  }
}

/** `\n` and `\r` stand for line breaks; any other escaped character is itself. */
function unescape(c: string): string {
  if (c === "n") return "\n";
  if (c === "r") return "\r";
  return c;
}

/** Appends `c` with a backslash when it is in `special`; line breaks become `\n` / `\r`. */
function pushEscaped(out: string[], c: string, special: string): void {
  if (c === "\n") out.push("\\n");
  else if (c === "\r") out.push("\\r");
  else if (c.length === 1 && special.includes(c)) out.push("\\", c);
  else out.push(c);
}

const BARE = "_.:/@+#%,?&=~-";

/**
 * `key=value` for output: bare when safe, else double-quoted; `` ` `` and `$` are escaped so they never pair
 * with markdown outside the directive.
 */
export function attr(key: string, value: string): string {
  let bare = value !== "";
  for (let i = 0; bare && i < value.length; i++) {
    const c = value.charCodeAt(i);
    const alnum = (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    if (!alnum && !BARE.includes(value.charAt(i))) bare = false;
  }
  if (bare) return `${key}=${value}`;
  const out: string[] = [`${key}="`];
  for (const c of value) pushEscaped(out, c, '"\\>`$[]');
  out.push('"');
  return out.join("");
}

/** `[label]` for output with `\`, `[` and `]` escaped. */
export function labelOut(text: string): string {
  const out: string[] = ["["];
  for (const c of text) pushEscaped(out, c, "\\[]`$");
  out.push("]");
  return out.join("");
}
