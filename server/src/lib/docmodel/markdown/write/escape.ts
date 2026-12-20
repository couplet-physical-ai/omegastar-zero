// Contextual, minimal escaping of text: only characters that would change meaning get a backslash.
import { shortcodeAt } from "../emoji.ts";
import { INLINES } from "../syntax.ts";
import { isAlphanumeric, isWhitespace } from "../../rs.ts";

/** Where a text run sits. */
export class Place {
  /** First thing on a source line: block syntax (`#`, `-`, `1.`, `>`, ...) must be neutralized. */
  blockStart = false;
  /** Leading whitespace would be stripped: write the first one as a character reference. */
  wsStart = false;
  /** Trailing whitespace would be stripped. */
  wsEnd = false;
  /** Last thing in a heading: a trailing ` #` run would be read as a closing sequence. */
  headingEnd = false;
  /** Inside link text (`[` and `]` must be escaped). */
  link = false;

  constructor(init: Partial<Place> = {}) {
    Object.assign(this, init);
  }

  /** `Place::default()`. */
  static default(): Place {
    return new Place();
  }
}

/** Textblock-wide state: whether `$` is escaped. */
export class Esc {
  dollar: boolean;

  constructor(dollar = false) {
    this.dollar = dollar;
  }

  /** `Esc::default()`. */
  static default(): Esc {
    return new Esc();
  }
}

const BOUNDARY = "!";

/** `char::is_ascii_punctuation`. */
function isAsciiPunct(c: string | undefined): boolean {
  if (c === undefined || c.length !== 1) return false;
  const n = c.charCodeAt(0);
  return (n >= 0x21 && n <= 0x2f) || (n >= 0x3a && n <= 0x40) || (n >= 0x5b && n <= 0x60) || (n >= 0x7b && n <= 0x7e);
}

function isAsciiAlpha(c: string | undefined): boolean {
  if (c === undefined || c.length !== 1) return false;
  const n = c.charCodeAt(0);
  return (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a);
}

function isAsciiAlnum(c: string | undefined): boolean {
  if (c === undefined || c.length !== 1) return false;
  const n = c.charCodeAt(0);
  return (n >= 0x30 && n <= 0x39) || (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a);
}

function isAsciiDigitC(c: string | undefined): boolean {
  return c !== undefined && c.length === 1 && c >= "0" && c <= "9";
}

function isAsciiHex(c: string): boolean {
  return c.length === 1 && /[0-9a-fA-F]/.test(c);
}

function spaceOrTab(c: string | undefined): boolean {
  return c === " " || c === "\t";
}

export function text(s: string, at: Place, esc: Esc): string {
  if (plain(s, at)) return s;
  const chars = Array.from(s);
  const out: string[] = [];
  const lead = at.wsStart && spaceOrTab(chars[0]) ? 1 : 0;
  const trailAt = at.wsEnd && spaceOrTab(chars[chars.length - 1]) ? chars.length - 1 : -1;
  const lineStart = at.blockStart && lead === 0 ? blockStart(chars) : undefined;
  const headingHash = at.headingEnd ? trailingHashes(chars) : undefined;
  let i = 0;
  while (i < chars.length) {
    const c = chars[i] as string;
    if (i < lead || i === trailAt) {
      out.push(c === "\t" ? "&#9;" : "&#32;");
    } else if (c === "*" || c === "_" || c === "~") {
      i = run(chars, i, Force.from(i === lineStart), out);
      continue;
    } else {
      const forced = i === lineStart || i === headingHash;
      if (forced || needs(chars, i, at, esc)) out.push("\\");
      out.push(c);
    }
    i += 1;
  }
  return out.join("");
}

/**
 * Letters, digits, inner spaces, `.` and `,` never need escaping (a line may not start with a digit; `www.`
 * would autolink).
 */
function plain(s: string, at: Place): boolean {
  let safe = true;
  for (let k = 0; k < s.length; k++) {
    const n = s.charCodeAt(k);
    const ok =
      (n >= 0x30 && n <= 0x39) || (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a) || n === 0x20 || n === 0x2e || n === 0x2c;
    if (!ok) {
      safe = false;
      break;
    }
  }
  const first = s.length > 0 ? s.charAt(0) : undefined;
  const lead = (at.wsStart && first === " ") || (at.blockStart && !isAsciiAlpha(first));
  // Only consulted when every unit is ASCII (non-ASCII bytes never match `www.`).
  const www = safe && /www\./i.test(s);
  const last = s.length > 0 ? s.charAt(s.length - 1) : undefined;
  return !(!safe || lead || www || (at.wsEnd && last === " "));
}

function needs(chars: readonly string[], i: number, at: Place, esc: Esc): boolean {
  const c = chars[i];
  if (c === undefined) return false;
  const next = chars[i + 1];
  switch (c) {
    case "\\":
      return next === undefined || isAsciiPunct(next) || isWhitespace(next);
    case "`":
    case "[":
      return true;
    case "]":
      return at.link;
    case "<":
      return next !== undefined && tagStart(next);
    case "&":
      return entityLike(chars, i + 1);
    case "$":
      return esc.dollar;
    case "{":
      return i === 0;
    case ":":
      return colon(chars, i, Position.from(at.blockStart)) || schemeColon(chars, i);
    case ".":
      return wwwDot(chars, i);
    default:
      return false;
  }
}

/** A character after `<` that makes it a tag, a comment, a declaration or an autolink to `CommonMark` and browsers. */
export function tagStart(n: string): boolean {
  return isAsciiAlpha(n) || n === "/" || n === "!" || n === "?";
}

/** `s` holds a `<` that could open a tag, comment or autolink. */
export function tagLike(s: string): boolean {
  let p = s.indexOf("<");
  while (p !== -1) {
    const n = s.charAt(p + 1);
    if (n !== "" && tagStart(n)) return true;
    p = s.indexOf("<", p + 1);
  }
  return false;
}

/** The `.` of `www.` after a non-alphanumeric: GFM autolinks it (escaping the dot stops that). */
export function wwwDot(chars: readonly string[], i: number): boolean {
  if (i < 3) return false;
  const start = i - 3;
  let www = start + 3 <= chars.length;
  for (let k = start; www && k < i; k++) {
    const c = chars[k];
    if (c !== "w" && c !== "W") www = false;
  }
  const before = start >= 1 ? chars[start - 1] : undefined;
  return www && chars[i] === "." && (before === undefined || !isAsciiAlnum(before));
}

/** The `:` of `scheme://`: GFM autolinks `http://`, `https://` and `ftp://` (every scheme is escaped, to be sure). */
export function schemeColon(chars: readonly string[], i: number): boolean {
  const slashes = i + 3 <= chars.length && chars[i + 1] === "/" && chars[i + 2] === "/";
  const scheme = i >= 1 && isAsciiAlpha(chars[i - 1]);
  return slashes && chars[i] === ":" && scheme;
}

/** `s` holds a bare-URL form GFM would autolink. */
export function autolinkLike(s: string): boolean {
  const chars = Array.from(s);
  for (let i = 0; i < chars.length; i++) {
    if (wwwDot(chars, i) || schemeColon(chars, i)) return true;
  }
  return false;
}

/** Whether a delimiter run is escaped whatever its neighbours. */
type Force = "Always" | "IfDelimiting";
const Force = {
  Always: "Always",
  IfDelimiting: "IfDelimiting",
  from(b: boolean): Force {
    return b ? "Always" : "IfDelimiting";
  },
} as const;

/** A `*`/`_`/`~` run: escaped as a whole when it could open or close emphasis (or starts a fence/rule). */
function run(chars: readonly string[], i: number, force: Force, out: string[]): number {
  const c = chars[i];
  if (c === undefined) return chars.length;
  let end = i;
  while (end < chars.length && chars[end] === c) end++;
  const prev = i >= 1 ? (chars[i - 1] as string) : BOUNDARY;
  const next = chars[end] ?? BOUNDARY;
  const len = end - i;
  const delim = force === Force.Always || (!(c === "~" && len > 2) && mayDelimit(c, len, prev, next));
  for (let k = i; k < end; k++) {
    if (delim) out.push("\\");
    out.push(c);
  }
  return end;
}

/**
 * `pulldown-cmark` classifies non-ASCII symbols as punctuation, but not combining marks or private-use characters.
 * Try both classifications for other non-ASCII characters that are neither alphanumeric nor whitespace.
 */
function unsure(c: string): boolean {
  return (c.codePointAt(0) as number) >= 0x80 && !isAlphanumeric(c) && !isWhitespace(c);
}

/** How an uncertain character is classified. */
type Unsure = "Punctuation" | "Plain";
const Unsure = {
  Punctuation: "Punctuation",
  Plain: "Plain",
  from(b: boolean): Unsure {
    return b ? "Punctuation" : "Plain";
  },
} as const;

function punctWith(c: string, guess: Unsure): boolean {
  return isAsciiPunct(c) || (unsure(c) && guess === Unsure.Punctuation);
}

/** Each side's uncertain character classified on its own: a symbol next to a format character (U+200B) differs. */
const GUESSES: readonly (readonly [boolean, boolean])[] = [
  [false, false],
  [false, true],
  [true, false],
  [true, true],
];

/** pulldown-cmark's `delim_run_can_open` with uncertain characters classified as `(before, after)`. */
function opens(c: string, len: number, prev: string, next: string, [gp, gn]: readonly [boolean, boolean]): boolean {
  if (isWhitespace(next)) return false;
  if ((c === "*" && !punctWith(next, Unsure.from(gn))) || (c === "~" && len > 1)) return true;
  return isWhitespace(prev) || punctWith(prev, Unsure.from(gp));
}

/** pulldown-cmark's `delim_run_can_close`. */
function closes(c: string, len: number, prev: string, next: string, [gp, gn]: readonly [boolean, boolean]): boolean {
  if (isWhitespace(prev)) return false;
  if ((c === "*" || (c === "~" && len > 1)) && !punctWith(prev, Unsure.from(gp))) return true;
  return isWhitespace(next) || punctWith(next, Unsure.from(gn));
}

/** The run can open under any classification (for escaping: when in doubt, escape). */
function mayDelimit(c: string, len: number, prev: string, next: string): boolean {
  return GUESSES.some((g) => opens(c, len, prev, next, g) || closes(c, len, prev, next, g));
}

/** The run surely opens (for writing a delimiter: it must work whatever the classification). */
export function canOpen(c: string, len: number, prev: string, next: string): boolean {
  return GUESSES.every((g) => opens(c, len, prev, next, g));
}

/** The run surely closes. */
export function canClose(c: string, len: number, prev: string, next: string): boolean {
  return GUESSES.every((g) => closes(c, len, prev, next, g));
}

/** `&name;`, `&#123;` or `&#x1F;`: would be decoded as a character reference. `rest` starts at index `from`. */
export function entityLike(rest: readonly string[], from = 0): boolean {
  const body: string[] = [];
  for (let k = from; k < rest.length && k < from + 34; k++) {
    const c = rest[k] as string;
    if (c === ";") break;
    body.push(c);
  }
  const closed = rest[from + body.length] === ";";
  let ok: boolean;
  if (body[0] === "#") {
    const num = body.slice(1);
    if (num[0] === "x" || num[0] === "X") {
      const hex = num.slice(1);
      ok = hex.length > 0 && hex.every(isAsciiHex);
    } else {
      ok = num.length > 0 && num.every((c) => isAsciiDigitC(c));
    }
  } else {
    ok = isAsciiAlpha(body[0]) && body.every((c) => isAsciiAlnum(c));
  }
  return closed && ok;
}

/** Where a character sits. */
type Position = "BlockStart" | "Within";
const Position = {
  BlockStart: "BlockStart",
  Within: "Within",
  from(b: boolean): Position {
    return b ? "BlockStart" : "Within";
  },
} as const;

/** A `:` that would start a directive, a `::` line or a known `:shortcode:`. */
function colon(chars: readonly string[], i: number, line: Position): boolean {
  const rest = chars.slice(i + 1, i + 1 + 48).join("");
  if (rest.startsWith(":")) return i === 0 && line === Position.BlockStart;
  let nameLen = 0;
  while (nameLen < rest.length) {
    const c = rest.charAt(nameLen);
    if (!(isAsciiAlnum(c) || c === "-")) break;
    nameLen++;
  }
  const name = rest.slice(0, nameLen);
  const named = INLINES.some(([n]) => n === name);
  const after = rest.charAt(nameLen);
  const opensDir = after === "[" || after === "{";
  return (named && opensDir) || shortcodeAt(rest) !== undefined;
}

/**
 * If `next` completes the final `:name` in `out` into a shortcode or directive, escape that colon.
 * Examples are `:x` + `:…` and `:date` + `[…]`. Returns the new `out`.
 */
export function unglue(out: string, next: string): string {
  const p = ungluePoint(out, next, (q) => {
    let n = 0;
    for (let k = q - 1; k >= 0 && out.charCodeAt(k) === 0x5c; k--) n++;
    return n;
  });
  return p === undefined ? out : `${out.slice(0, p)}\\${out.slice(p)}`;
}

/**
 * For buffer-end `unglue`, `tail` holds up to 65 final UTF-16 units, or the whole buffer.
 * `slashesBefore(p)` counts preceding backslashes across the buffer. Return the insertion point in `tail`, if needed.
 */
export function ungluePoint(
  tail: string,
  next: string,
  slashesBefore: (p: number) => number,
): number | undefined {
  if (next !== ":" && next !== "[" && next !== "{") return undefined;
  // The last `:` within the final 65 bytes (a suffix of at most 65 bytes spans at most 65 UTF-16 units).
  let p = -1;
  for (let k = tail.length - 1; k >= 0 && k >= tail.length - 65; k--) {
    if (tail.charCodeAt(k) === 0x3a) {
      p = k;
      break;
    }
  }
  if (p === -1 || utf8LenSuffix(tail, p) > 65) return undefined;
  const name = tail.slice(p + 1);
  if (name.length === 0) return undefined;
  let hit: boolean;
  if (next === ":") {
    const sc = shortcodeAt(`${name}:`);
    hit = sc !== undefined && sc[0] === name;
  } else {
    hit = INLINES.some(([n]) => n === name);
  }
  if (!hit) return undefined;
  const escaped = slashesBefore(p) % 2 === 1;
  return escaped ? undefined : p;
}

/** UTF-8 length of `s[from..]` (UTF-16 offset). */
function utf8LenSuffix(s: string, from: number): number {
  let n = 0;
  for (let i = from; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/** The index to escape when a line starting with `chars` would read as block syntax. */
function blockStart(chars: readonly string[]): number | undefined {
  const first = chars[0];
  if (first === undefined) return undefined;
  const after = (n: number): boolean => {
    const c = chars[n];
    return c === undefined || spaceOrTab(c);
  };
  let digits = 0;
  while (digits < 10 && digits < chars.length && isAsciiDigitC(chars[digits])) digits++;
  let hashes = 0;
  while (hashes < 7 && hashes < chars.length && chars[hashes] === "#") hashes++;
  const d = chars[digits];
  const ordered = digits >= 1 && digits <= 9 && (d === "." || d === ")") && after(digits + 1);
  if (ordered) return digits;
  let hit: boolean;
  switch (first) {
    case "#":
      hit = hashes >= 1 && hashes <= 6 && after(hashes);
      break;
    case ">":
      hit = true;
      break;
    case "-":
    case "+":
      hit = after(1);
      break;
    case "~":
      hit = chars.slice(0, 3).every((c) => c === "~");
      break;
    default:
      hit = false;
  }
  return hit || ruleLine(chars) || tableLine(chars) ? 0 : undefined;
}

/** Thematic breaks and setext underlines: `---`, `***`, `___`, `===`, including spaced variants. */
function ruleLine(chars: readonly string[]): boolean {
  const c = chars[0];
  if (c === undefined) return false;
  let marks = 0;
  let only = true;
  for (const x of chars) {
    if (x === c) marks++;
    else if (!spaceOrTab(x)) only = false;
  }
  return (c === "-" || c === "*" || c === "_" || c === "=") && only && (marks >= 3 || c === "=" || (c === "-" && marks >= 1));
}

/** A line that could be a GFM delimiter row (`| --- | :-: |`). */
function tableLine(chars: readonly string[]): boolean {
  return (
    chars.includes("|") &&
    chars.includes("-") &&
    chars.every((c) => c === "|" || c === "-" || c === ":" || c === " " || c === "\t")
  );
}

/** A heading's closing-sequence lookalike: a run of `#` at the end, preceded by a space or alone. */
function trailingHashes(chars: readonly string[]): number | undefined {
  let n = 0;
  while (n < chars.length && chars[chars.length - 1 - n] === "#") n++;
  const start = chars.length - n;
  const spaced = start === 0 || spaceOrTab(chars[start - 1]);
  return n > 0 && spaced ? start : undefined;
}
