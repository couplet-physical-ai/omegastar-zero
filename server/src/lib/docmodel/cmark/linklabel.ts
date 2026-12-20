//! Link label parsing and matching.

import { isAsciiPunctuation } from "./puncttable.ts";
import { decodeUtf8 } from "./strings.ts";

export type ReferenceLabel = { kind: "Link"; label: string } | { kind: "Footnote"; label: string };

/**
 * `UniCase<CowStr>`: the label as written. Maps that Rust keys by `UniCase` key by `uniCaseKey(label)` here
 * (see unicase.ts) and keep the label itself next to the value.
 */
export type LinkLabel = string;

export type FootnoteLabel = string;

/**
 * The line break handler of `scan_link_label_rest`: given the bytes after a line break, returns the number of bytes
 * to skip, or `undefined` to abort parsing the label.
 */
export type LinebreakHandler = (bytes: Uint8Array) => number | undefined;

function isAsciiWhitespace(c: number): boolean {
  return (c >= 0x09 && c <= 0x0d) || c === 0x20;
}

/** `scan_eol` on `bytes[ix..to]`. */
function scanEolAt(bytes: Uint8Array, ix: number, to: number): number | undefined {
  if (ix >= to) return 0;
  const c = bytes[ix];
  if (c === 0x0a) return 1;
  if (c === 0x0d) return ix + 1 < to && bytes[ix + 1] === 0x0a ? 2 : 1;
  return undefined;
}

const ASCII_WS_EDGES = /^[ \r\n\t]+|[ \r\n\t]+$/g;

/** The ASCII whitespace that `trim_matches(|c| matches!(c, ' ' | '\r' | '\n' | '\t'))` removes. */
function isEdgeSpace(b: number): boolean {
  return b === 0x20 || b === 0x0d || b === 0x0a || b === 0x09;
}

/** `str::from_utf8(&bytes[a..b])` trimmed of edge spaces (the trimmed chars are ASCII, so bytes can be cut first). */
function decodeTrimmed(bytes: Uint8Array, a: number, b: number): string {
  while (a < b && isEdgeSpace(bytes[a] as number)) a++;
  while (b > a && isEdgeSpace(bytes[b - 1] as number)) b--;
  if (b - a === 1 && (bytes[a] as number) < 0x80) return String.fromCharCode(bytes[a] as number);
  return decodeUtf8(bytes, a, b);
}

/**
 * Assumes the opening bracket has been scanned. The handler receives bytes after a line break and returns the byte
 * count to skip. Return `undefined` to abort parsing.
 * Success returns the bytes read through the closing bracket and the parsed label.
 * `bytes` is UTF-8 text after the opening bracket, starting at a character boundary.
 */
export function scanLinkLabelRest(
  all: Uint8Array,
  linebreakHandler: LinebreakHandler,
  isInTable: boolean,
  from = 0,
  to = all.length,
): [number, string] | undefined {
  // The label is `all[from..to]` with no sub-array per call; `ix` counts from `from`.
  const len = to - from;
  let ix = 0;
  let onlyWhiteSpace = true;
  let codepoints = 0;
  // no worries, doesn't allocate until we push things onto it
  const label: string[] = [];
  let mark = 0;

  for (;;) {
    if (codepoints >= 1000) {
      return undefined;
    }
    if (ix >= len) return undefined;
    const b = all[from + ix] as number;
    if (b === 0x5b /* [ */) {
      return undefined;
    } else if (b === 0x5d /* ] */) {
      break;
    } else if (b === 0x7c /* | */ && isInTable && ix !== 0 && all[from + ix - 1] === 0x5c) {
      // Link-reference labels usually preserve backslash escapes.
      // Tables change `\|` to `|` in a separate pass before inline parsing.
      // This branch requires an even number of backslashes before `|`.
      label.push(decodeUtf8(all, from + mark, from + ix - 1));
      label.push("|");
      ix += 1;
      onlyWhiteSpace = false;
      mark = ix;
    } else if (b === 0x5c /* \ */ && isInTable && ix + 1 < len && all[from + ix + 1] === 0x7c) {
      // This branch requires an odd number of backslashes before `|`.
      label.push(decodeUtf8(all, from + mark, from + ix));
      label.push("|");
      ix += 2;
      codepoints += 1;
      onlyWhiteSpace = false;
      mark = ix;
    } else if (b === 0x5c && (ix + 1 >= len || isAsciiPunctuation(all[from + ix + 1] as number))) {
      // `*bytes.get(ix + 1)?`: the label ends inside the escape
      if (ix + 1 >= len) return undefined;
      ix += 2;
      codepoints += 2;
      onlyWhiteSpace = false;
    } else if (isAsciiWhitespace(b)) {
      // normalize labels by collapsing whitespaces, including linebreaks
      let whitespaces = 0;
      let linebreaks = 0;
      const whitespaceStart = ix;

      while (ix < len && isAsciiWhitespace(all[from + ix] as number)) {
        const eolBytes = scanEolAt(all, from + ix, to);
        if (eolBytes !== undefined) {
          linebreaks += 1;
          if (linebreaks > 1) {
            return undefined;
          }
          ix += eolBytes;
          const skip = linebreakHandler(all.subarray(from + ix, to));
          if (skip === undefined) return undefined;
          ix += skip;
          whitespaces += 2; // indicate that we need to replace
        } else {
          whitespaces += all[from + ix] === 0x20 ? 1 : 2;
          ix += 1;
        }
      }
      if (whitespaces > 1) {
        label.push(decodeUtf8(all, from + mark, from + whitespaceStart));
        label.push(" ");
        mark = ix;
        codepoints += ix - whitespaceStart;
      } else {
        codepoints += 1;
      }
    } else {
      onlyWhiteSpace = false;
      ix += 1;
      if ((b & 0b1000_0000) !== 0) {
        codepoints += 1;
      }
    }
  }

  if (onlyWhiteSpace) {
    return undefined;
  }
  let cow: string;
  if (mark === 0) {
    cow = decodeTrimmed(all, from, from + ix);
  } else {
    label.push(decodeUtf8(all, from + mark, from + ix));
    cow = label.join("").replace(ASCII_WS_EDGES, "");
  }
  return [ix + 1, cow];
}
