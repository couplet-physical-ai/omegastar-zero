// pulldown-cmark 0.13.6 (MIT), ported to TypeScript: puncttable.rs.
//! CommonMark punctuation set based on spec and Unicode properties.

// CommonMark's Unicode punctuation is general category P (punctuation) or S (symbol); the runtime's Unicode
// property escapes stand in for the generated table.
const UNICODE_PUNCTUATION = /[\p{P}\p{S}]/u;

/** `is_ascii_punctuation(c: u8)`: `!` to `/`, `:` to `@`, `[` to `` ` ``, `{` to `~`. */
export function isAsciiPunctuation(c: number): boolean {
  return (c >= 0x21 && c <= 0x2f) || (c >= 0x3a && c <= 0x40) || (c >= 0x5b && c <= 0x60) || (c >= 0x7b && c <= 0x7e);
}

/** `is_punctuation` on a code point number. */
export function isPunctuationCp(cp: number): boolean {
  if (cp < 128) return isAsciiPunctuation(cp);
  return UNICODE_PUNCTUATION.test(String.fromCodePoint(cp));
}

/** `is_punctuation(c: char)`: `c` is one code point. */
export function isPunctuation(c: string): boolean {
  const cp = c.codePointAt(0) as number;
  if (cp < 128) return isAsciiPunctuation(cp);
  return UNICODE_PUNCTUATION.test(c);
}
