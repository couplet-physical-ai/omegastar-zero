// String helpers mirror Rust.
// Rust `str::len()` counts UTF-8 bytes, while `chars()` iterates code points.
// Whitespace and trimming use JavaScript's `\s` and `String.prototype.trim`.
// JavaScript includes U+FEFF and omits U+0085, the reverse of Rust `White_Space`.

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

/** `str::len()`: the UTF-8 byte length (the built-in `Buffer.byteLength`; a lone surrogate counts 3, as U+FFFD). */
export function utf8Len(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

/** `s.as_bytes()`. */
export function utf8(s: string): Uint8Array {
  return encoder.encode(s);
}

/** `String::from_utf8_lossy(bytes)`. */
export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/** `s.chars().count()`. */
export function charCount(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

/** `s.chars().collect::<Vec<char>>()`, each char as a one-code-point string. */
export function chars(s: string): string[] {
  return Array.from(s);
}

/** `s.encode_utf16().count()` (the JS length). */
export function utf16Len(s: string): number {
  return s.length;
}

/** UTF-8 byte offset → UTF-16 offset in `s` (offset at a char boundary). */
export function byteToUtf16(s: string, byte: number): number {
  let b = 0;
  let i = 0;
  while (i < s.length && b < byte) {
    const c = s.codePointAt(i) as number;
    b += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
    i += c >= 0x10000 ? 2 : 1;
  }
  return i;
}

/** UTF-16 offset → UTF-8 byte offset in `s`. */
export function utf16ToByte(s: string, unit: number): number {
  return utf8Len(s.slice(0, unit));
}

const SPACE = /^\s$/u;
const ALPHABETIC = /^\p{Alphabetic}$/u;
const NUMERIC = /^\p{N}$/u;
const ALPHANUMERIC = /^[\p{Alphabetic}\p{N}]$/u;
const LOWERCASE = /^\p{Lowercase}$/u;
const UPPERCASE = /^\p{Uppercase}$/u;
const CONTROL = /^\p{Cc}$/u;

/**
 * Whitespace for one code point: the built-in `\s` (ECMAScript WhiteSpace + LineTerminator).
 * Rust `White_Space` includes U+0085 and excludes U+FEFF; JavaScript does the reverse.
 */
export function isWhitespace(c: string): boolean {
  return SPACE.test(c);
}

/** `char::is_alphabetic`. */
export function isAlphabetic(c: string): boolean {
  const n = c.charCodeAt(0);
  if (n < 0x80) return (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a);
  return ALPHABETIC.test(c);
}

/** `char::is_numeric` (general categories Nd, Nl, No). */
export function isNumeric(c: string): boolean {
  const n = c.charCodeAt(0);
  if (n < 0x80) return n >= 0x30 && n <= 0x39;
  return NUMERIC.test(c);
}

/** `char::is_alphanumeric`. */
export function isAlphanumeric(c: string): boolean {
  const n = c.charCodeAt(0);
  if (n < 0x80) return (n >= 0x30 && n <= 0x39) || (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a);
  return ALPHANUMERIC.test(c);
}

/** `char::is_lowercase`. */
export function isLowercase(c: string): boolean {
  return LOWERCASE.test(c);
}

/** `char::is_uppercase`. */
export function isUppercase(c: string): boolean {
  return UPPERCASE.test(c);
}

/** `char::is_control` (general category Cc). */
export function isControl(c: string): boolean {
  return CONTROL.test(c);
}

/** `u8::is_ascii_whitespace` / `char::is_ascii_whitespace`: space, \t, \n, \x0C, \r (not \x0B). */
export function isAsciiWhitespace(c: string | number): boolean {
  const n = typeof c === "number" ? c : c.charCodeAt(0);
  return n === 0x20 || n === 0x09 || n === 0x0a || n === 0x0c || n === 0x0d;
}

/** `is_ascii_alphanumeric`. */
export function isAsciiAlphanumeric(c: string | number): boolean {
  const n = typeof c === "number" ? c : c.length === 1 ? c.charCodeAt(0) : -1;
  return (n >= 0x30 && n <= 0x39) || (n >= 0x41 && n <= 0x5a) || (n >= 0x61 && n <= 0x7a);
}

/** `is_ascii_digit`. */
export function isAsciiDigit(c: string | number): boolean {
  const n = typeof c === "number" ? c : c.length === 1 ? c.charCodeAt(0) : -1;
  return n >= 0x30 && n <= 0x39;
}

/** `str::trim`: the built-in `String.prototype.trim` (see `isWhitespace` for the two code points that differ). */
export function trim(s: string): string {
  return s.trim();
}

/** `str::trim_start`: the built-in. */
export function trimStart(s: string): string {
  return s.trimStart();
}

/** `str::trim_end`: the built-in. */
export function trimEnd(s: string): string {
  return s.trimEnd();
}

/** `str::to_ascii_lowercase`. */
export function toAsciiLowercase(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** `str::to_ascii_uppercase`. */
export function toAsciiUppercase(s: string): string {
  return s.replace(/[a-z]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 32));
}

// KEEP(H1 v0.2.5 data): plain Number and BigInt read stored attribute text differently, since they turn an empty
// value into 0, accept `0x10` and refuse `inf`.
// Evidence: /data/omz/v03/libs/misc/RESULT.md row 5 and /data/omz/v03/libs/REPORT.md section 13d.
/** Rust `str::parse::<i64>()`: optional `+`/`-`, ASCII digits only, no spaces; `undefined` on error or overflow. */
export function parseI64(s: string): number | undefined {
  if (!/^[+-]?[0-9]+$/.test(s)) return undefined;
  const b = BigInt(s.startsWith("+") ? s.slice(1) : s);
  if (b < -9223372036854775808n || b > 9223372036854775807n) return undefined;
  return Number(b);
}

/** Rust `str::parse::<u64>()` (also `usize` on 64-bit): optional `+`, digits only; `undefined` on error/overflow. */
export function parseU64(s: string): number | undefined {
  if (!/^\+?[0-9]+$/.test(s)) return undefined;
  const b = BigInt(s.startsWith("+") ? s.slice(1) : s);
  if (b > 18446744073709551615n) return undefined;
  return Number(b);
}

/** Rust `str::parse::<u32>()`. */
export function parseU32(s: string): number | undefined {
  const n = parseU64(s);
  return n !== undefined && n <= 0xffffffff ? n : undefined;
}

/**
 * Rust `str::parse::<f64>()`: optional sign, `inf`/`infinity`/`nan` (case-insensitive), or a decimal number.
 * Decimals may use a fraction and exponent (`5.`, `.5`, `1e5`), with at least one digit.
 * Spaces and hex are rejected; parse errors return `undefined`.
 */
export function parseF64(s: string): number | undefined {
  const m = /^([+-]?)(?:(inf|infinity|nan)|([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?)$/i.exec(s);
  if (m === null) return undefined;
  const neg = m[1] === "-";
  if (m[2] !== undefined) {
    const word = m[2].toLowerCase();
    if (word === "nan") return Number.NaN;
    return neg ? -Infinity : Infinity;
  }
  const v = Number(`${m[3]}${m[4] ?? ""}`);
  return neg ? -v : v;
}

/** Rust `str::parse::<bool>()`: exactly `true` or `false`. */
export function parseBool(s: string): boolean | undefined {
  return s === "true" ? true : s === "false" ? false : undefined;
}

const NOT_PRINTABLE = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}]$/u;
const GRAPHEME_EXTEND = /^\p{Grapheme_Extend}$/u;

/**
 * Rust `format!("{:?}", s)` for a `&str`: quoted, with `\0 \t \r \n \\ \"` escaped.
 * Grapheme-extending or non-printable characters become `\u{hex}`.
 * This includes Cc, Cf, Cs, Co, Cn, Zl, Zp and Zs, except space.
 */
export function debugStr(s: string): string {
  const out: string[] = ['"'];
  for (const c of s) {
    const cp = c.codePointAt(0) as number;
    if (cp >= 0x20 && cp < 0x7f && c !== "\\" && c !== '"') {
      out.push(c);
      continue;
    }
    switch (c) {
      case "\0":
        out.push("\\0");
        continue;
      case "\t":
        out.push("\\t");
        continue;
      case "\r":
        out.push("\\r");
        continue;
      case "\n":
        out.push("\\n");
        continue;
      case "\\":
        out.push("\\\\");
        continue;
      case '"':
        out.push('\\"');
        continue;
    }
    if (GRAPHEME_EXTEND.test(c) || NOT_PRINTABLE.test(c)) out.push(`\\u{${cp.toString(16)}}`);
    else out.push(c);
  }
  out.push('"');
  return out.join("");
}
