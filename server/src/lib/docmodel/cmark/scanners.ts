// pulldown-cmark 0.13.6 (MIT).
//! Scanners for fragments of CommonMark syntax
//
// Byte-level scanners use UTF-8 `Uint8Array` data. Callers pass `bytes.subarray(ix)` to scan from an offset.
// Scanners that accept text and byte offsets receive the full UTF-8 array and return decoded strings.
// Offsets and lengths count UTF-8 bytes.

import { fromUtf8 } from "../rs.ts";
import { getEntity } from "./entities.ts";
import type { Alignment, BlockQuoteKind, HeadingLevel } from "./lib.ts";
import { LinkType } from "./lib.ts";
import type { HtmlScanGuard } from "./parse.ts";
import { isAsciiPunctuation, isPunctuation, isPunctuationCp } from "./puncttable.ts";

export { isAsciiPunctuation, isPunctuation, isPunctuationCp };

/** `Result<usize, usize>`. */
export type ScanResult = { ok: true; value: number } | { ok: false; value: number };

/** `newline_handler: Option<&dyn Fn(&[u8]) -> usize>`: returns the number of bytes to skip. */
export type NewlineHandler = ((bytes: Uint8Array) => number) | undefined;

const B_TAB = 0x09;
const B_NL = 0x0a;
const B_CR = 0x0d;
const B_SPACE = 0x20;

// sorted for binary search
const HTML_TAGS: readonly string[] = [
  "address",
  "article",
  "aside",
  "base",
  "basefont",
  "blockquote",
  "body",
  "caption",
  "center",
  "col",
  "colgroup",
  "dd",
  "details",
  "dialog",
  "dir",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "footer",
  "form",
  "frame",
  "frameset",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "head",
  "header",
  "hr",
  "html",
  "iframe",
  "legend",
  "li",
  "link",
  "main",
  "menu",
  "menuitem",
  "nav",
  "noframes",
  "ol",
  "optgroup",
  "option",
  "p",
  "param",
  "search",
  "section",
  "summary",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "title",
  "tr",
  "track",
  "ul",
];

/** `&data[a..b]` of valid UTF-8, decoded. */
function decodeRange(data: Uint8Array, a: number, b: number): string {
  if (a >= b) return "";
  // ASCII fast path for short slices
  if (b - a <= 64) {
    let s = "";
    for (let k = a; k < b; k++) {
      const c = data[k] as number;
      if (c >= 0x80) return fromUtf8(data.subarray(a, b));
      s += String.fromCharCode(c);
    }
    return s;
  }
  return fromUtf8(data.subarray(a, b));
}

/** `scan_eol(&bytes[i..])` without slicing. */
function eolAt(bytes: Uint8Array, i: number): number | undefined {
  if (i >= bytes.length) return 0;
  const c = bytes[i] as number;
  if (c === B_NL) return 1;
  if (c === B_CR) return i + 1 < bytes.length && bytes[i + 1] === B_NL ? 2 : 1;
  return undefined;
}

/** `scan_whitespace_no_nl(&bytes[i..])` without slicing. */
function whitespaceNoNlAt(bytes: Uint8Array, i: number): number {
  let j = i;
  while (j < bytes.length && isAsciiWhitespaceNoNl(bytes[j] as number)) j++;
  return j - i;
}

/** `scan_blank_line(&bytes[i..])` without slicing. */
function blankLineAt(bytes: Uint8Array, i: number): number | undefined {
  const n = whitespaceNoNlAt(bytes, i);
  const e = eolAt(bytes, i + n);
  return e === undefined ? undefined : n + e;
}

/** `scan_ch_repeat(&bytes[i..], c)` without slicing. */
function chRepeatAt(bytes: Uint8Array, i: number, c: number): number {
  let j = i;
  while (j < bytes.length && bytes[j] === c) j++;
  return j - i;
}

/** `scan_nextline(&bytes[i..])` without slicing. */
function nextlineAt(bytes: Uint8Array, i: number): number {
  const x = bytes.indexOf(B_NL, i);
  return x < 0 ? bytes.length - i : x - i + 1;
}

/**
 * Analysis of the beginning of a line, including indentation and container
 * markers. Fields are plain so callers may save and restore with `clone()` / `Object.assign`.
 */
export class LineStart {
  bytes: Uint8Array;
  ix: number;

  // Position in `bytes` after the last scanned tab. Initially zero.
  // No tabs occur between `ix` and this position. For block structure, treat it as a tab stop.
  // Valid while scanning the line's initial portion. Interior-structure methods do not update it.
  tabStart: number;

  // In block-structure contexts, tabs behave as spaces with tab stops every four characters.
  // This is the remaining logical space before `ix` when a tab's width has not been fully consumed.
  spacesRemaining: number;

  // no thematic breaks can occur before this offset.
  // this prevents scanning over and over up to a certain point
  minHruleOffset: number;

  /**
   * `bytes` holds the full input; `ix` and `tabStart` index it directly, so no per-line subarray is created.
   * `bytesScanned()` and `minHruleOffset` remain relative to `base`.
   */
  base: number;

  constructor(bytes: Uint8Array, base = 0) {
    this.bytes = bytes;
    this.base = base;
    this.tabStart = base;
    this.ix = base;
    this.spacesRemaining = 0;
    this.minHruleOffset = 0;
  }

  /** `Clone::clone`. */
  clone(): LineStart {
    const c = new LineStart(this.bytes, this.base);
    c.ix = this.ix;
    c.tabStart = this.tabStart;
    c.spacesRemaining = this.spacesRemaining;
    c.minHruleOffset = this.minHruleOffset;
    return c;
  }

  /** `*self = other.clone()`. */
  restore(other: LineStart): void {
    this.bytes = other.bytes;
    this.base = other.base;
    this.ix = other.ix;
    this.tabStart = other.tabStart;
    this.spacesRemaining = other.spacesRemaining;
    this.minHruleOffset = other.minHruleOffset;
  }

  /**
   * Try to scan a number of spaces.
   *
   * Returns true if all spaces were consumed.
   *
   * Note: consumes some spaces even if not successful.
   */
  scanSpace(nSpace: number): boolean {
    return this.scanSpaceInner(nSpace) === 0;
  }

  /**
   * Scan a number of spaces up to a maximum.
   *
   * Returns number of spaces scanned.
   */
  scanSpaceUpto(nSpace: number): number {
    return nSpace - this.scanSpaceInner(nSpace);
  }

  /** Returns unused remainder of spaces. */
  private scanSpaceInner(nSpaceIn: number): number {
    let nSpace = nSpaceIn;
    // Consume any common prefix between the number of spaces we
    // want and the number of unscanned tab-introduced spaces.
    const nFromRemaining = Math.min(this.spacesRemaining, nSpace);
    this.spacesRemaining -= nFromRemaining;
    nSpace -= nFromRemaining;

    const bytes = this.bytes;
    while (nSpace > 0 && this.ix < bytes.length) {
      const b = bytes[this.ix] as number;
      if (b === B_SPACE) {
        this.ix += 1;
        nSpace -= 1;
      } else if (b === B_TAB) {
        const spaces = 4 - ((this.ix - this.tabStart) % 4);
        this.ix += 1;
        this.tabStart = this.ix;
        const n = Math.min(spaces, nSpace);
        nSpace -= n;

        // Record the unscanned portion of the tab.
        this.spacesRemaining = spaces - n;
      } else {
        break;
      }
    }
    return nSpace;
  }

  /** Scan all available ASCII whitespace (not including eol). */
  scanAllSpace(): void {
    this.spacesRemaining = 0;
    const bytes = this.bytes;
    let ix = this.ix;
    while (ix < bytes.length) {
      const b = bytes[ix] as number;
      if (b !== B_SPACE && b !== B_TAB) break;
      ix++;
    }
    this.ix = ix;
  }

  /** Determine whether we're at end of line (includes end of file). */
  isAtEol(): boolean {
    if (this.ix >= this.bytes.length) return true;
    const c = this.bytes[this.ix] as number;
    return c === B_CR || c === B_NL;
  }

  private scanCh(c: number): boolean {
    if (this.ix < this.bytes.length && this.bytes[this.ix] === c) {
      this.ix += 1;
      return true;
    }
    return false;
  }

  /** `tag` is lowercase ASCII. */
  private scanCaseInsensitive(tag: string): boolean {
    if (this.bytes.length - this.ix < tag.length) {
      return false;
    }
    for (let k = 0; k < tag.length; k++) {
      let b = this.bytes[this.ix + k] as number;
      if (b >= 0x41 && b <= 0x5a) b += 0x20;
      if (b !== tag.charCodeAt(k)) return false;
    }
    this.ix += tag.length;
    return true;
  }

  scanBlockquoteTag(): BlockQuoteKind | undefined {
    const savedIx = this.ix;
    let tag: BlockQuoteKind | undefined;
    if (this.scanCh(0x5b /* [ */) && this.scanCh(0x21 /* ! */)) {
      let t: BlockQuoteKind | undefined;
      if (this.scanCaseInsensitive("note")) {
        t = "Note";
      } else if (this.scanCaseInsensitive("tip")) {
        t = "Tip";
      } else if (this.scanCaseInsensitive("important")) {
        t = "Important";
      } else if (this.scanCaseInsensitive("warning")) {
        t = "Warning";
      } else if (this.scanCaseInsensitive("caution")) {
        t = "Caution";
      } else {
        t = undefined;
      }
      if (t !== undefined && this.scanCh(0x5d /* ] */)) {
        const nl = blankLineAt(this.bytes, this.ix);
        if (nl !== undefined) {
          this.ix += nl;
          tag = t;
        } else {
          tag = undefined;
        }
      } else {
        tag = undefined;
      }
    } else {
      tag = undefined;
    }
    if (tag === undefined) {
      this.ix = savedIx;
    }
    return tag;
  }

  scanBlockquoteMarker(): boolean {
    if (this.scanCh(0x3e /* > */)) {
      this.scanSpace(1);
      return true;
    }
    return false;
  }

  /**
   * Scan a definition marker.
   *
   * Definition markers are single colons, preceded by at most three spaces
   * and followed by at most three spaces. The indentation of following
   * lines is equal to the whole size of the marker, including the colon.
   *
   * If one is found, it will make the preceding paragraph into a definition
   * list title.
   *
   * Returns the indentation amount, or `undefined` when the input is not a definition list marker.
   */
  scanDefinitionListDefinitionMarkerWithIndent(indent: number): number | undefined {
    const save = this.clone();
    if (this.scanCh(0x3a /* : */)) {
      const save2 = this.clone();
      if (this.scanSpace(5)) {
        this.restore(save2);
        return indent + 1 + this.scanSpaceUpto(1);
      }
      this.restore(save2);
      return indent + 1 + this.scanSpaceUpto(5);
    }
    this.restore(save);
    return undefined;
  }

  /**
   * Scan a list marker.
   *
   * Returns the marker character, its start index, and indentation in spaces.
   * Ordered markers end with `.` or `)`. Bullet markers are `-`, `+`, or `*`.
   */
  scanListMarkerWithIndent(indent: number): [number, number, number] | undefined {
    const sIx = this.ix;
    const sTab = this.tabStart;
    const sRem = this.spacesRemaining;
    const sMin = this.minHruleOffset;
    const bytes = this.bytes;
    if (this.ix < bytes.length) {
      const c = bytes[this.ix] as number;
      if (c === 0x2d || c === 0x2b || c === 0x2a) {
        if (this.ix - this.base >= this.minHruleOffset) {
          // there could be an hrule here
          const r = scanHrule(bytes.subarray(this.ix));
          if (!r.ok) {
            this.minHruleOffset = r.value;
          } else {
            this.ix = sIx;
            this.tabStart = sTab;
            this.spacesRemaining = sRem;
            this.minHruleOffset = sMin;
            return undefined;
          }
        }
        this.ix += 1;
        if (this.scanSpace(1) || this.isAtEol()) {
          return this.finishListMarker(c, 0, indent + 2);
        }
      } else if (c >= 0x30 && c <= 0x39) {
        const startIx = this.ix;
        let ix = this.ix + 1;
        let val = c - 0x30;
        while (ix < bytes.length && ix - startIx < 10) {
          const c2 = bytes[ix] as number;
          ix += 1;
          if (c2 >= 0x30 && c2 <= 0x39) {
            val = val * 10 + (c2 - 0x30);
          } else if (c2 === 0x29 || c2 === 0x2e) {
            this.ix = ix;
            if (this.scanSpace(1) || this.isAtEol()) {
              return this.finishListMarker(c2, val, indent + 1 + ix - startIx);
            }
            break;
          } else {
            break;
          }
        }
      }
    }
    this.ix = sIx;
    this.tabStart = sTab;
    this.spacesRemaining = sRem;
    this.minHruleOffset = sMin;
    return undefined;
  }

  private finishListMarker(c: number, start: number, indentIn: number): [number, number, number] {
    let indent = indentIn;
    const sIx = this.ix;
    const sTab = this.tabStart;
    const sRem = this.spacesRemaining;
    const sMin = this.minHruleOffset;

    // skip the rest of the line if it's blank
    if (blankLineAt(this.bytes, this.ix) !== undefined) {
      return [c, start, indent];
    }

    const postIndent = this.scanSpaceUpto(4);
    if (postIndent < 4) {
      indent += postIndent;
    } else {
      this.ix = sIx;
      this.tabStart = sTab;
      this.spacesRemaining = sRem;
      this.minHruleOffset = sMin;
    }
    return [c, start, indent];
  }

  /**
   * Returns `is_checked` when a task list marker was found. Resets itself
   * to original state otherwise.
   */
  scanTaskListMarker(): boolean | undefined {
    const save = this.clone();
    this.scanSpaceUpto(3);

    if (!this.scanCh(0x5b /* [ */)) {
      this.restore(save);
      return undefined;
    }
    let isChecked: boolean;
    const c = this.bytes[this.ix];
    if (c !== undefined && isAsciiWhitespaceNoNl(c)) {
      this.ix += 1;
      isChecked = false;
    } else if (c === 0x78 || c === 0x58) {
      this.ix += 1;
      isChecked = true;
    } else {
      this.restore(save);
      return undefined;
    }
    if (!this.scanCh(0x5d /* ] */)) {
      this.restore(save);
      return undefined;
    }
    const after = this.bytes[this.ix];
    if (!(after !== undefined && isAsciiWhitespace(after))) {
      this.restore(save);
      return undefined;
    }
    return isChecked;
  }

  bytesScanned(): number {
    return this.ix - this.base;
  }

  remainingSpace(): number {
    return this.spacesRemaining;
  }
}

export function isAsciiWhitespace(c: number): boolean {
  return (c >= 0x09 && c <= 0x0d) || c === B_SPACE;
}

export function isAsciiWhitespaceNoNl(c: number): boolean {
  return c === B_TAB || c === 0x0b || c === 0x0c || c === B_SPACE;
}

function isAsciiAlpha(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
}

function isAsciiAlphanumeric(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a);
}

function isAsciiLetterdigitdash(c: number): boolean {
  return c === 0x2d || isAsciiAlphanumeric(c);
}

function isDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isValidUnquotedAttrValueChar(c: number): boolean {
  switch (c) {
    case 0x27: // '
    case 0x22: // "
    case 0x20: // space
    case 0x3d: // =
    case 0x3e: // >
    case 0x3c: // <
    case 0x60: // `
    case 0x0a:
    case 0x0d:
      return false;
    default:
      return true;
  }
}

/** ASCII whitespace excluding vertical tab. */
function isStdAsciiWhitespace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

// scan a single character
export function scanCh(data: Uint8Array, c: number): number {
  return data.length > 0 && data[0] === c ? 1 : 0;
}

export function scanWhile(data: Uint8Array, f: (c: number) => boolean): number {
  let i = 0;
  while (i < data.length && f(data[i] as number)) i++;
  return i;
}

export function scanRevWhile(data: Uint8Array, f: (c: number) => boolean): number {
  let n = 0;
  let i = data.length - 1;
  while (i >= 0 && f(data[i] as number)) {
    n++;
    i--;
  }
  return n;
}

export function scanChRepeat(data: Uint8Array, c: number): number {
  return chRepeatAt(data, 0, c);
}

// Note: this scans ASCII whitespace only, for Unicode whitespace use
// a different function.
export function scanWhitespaceNoNl(data: Uint8Array): number {
  return whitespaceNoNlAt(data, 0);
}

function scanAttrValueChars(data: Uint8Array, i: number): number {
  let j = i;
  while (j < data.length && isValidUnquotedAttrValueChar(data[j] as number)) j++;
  return j - i;
}

export function scanEol(bytes: Uint8Array): number | undefined {
  return eolAt(bytes, 0);
}

export function scanBlankLine(bytes: Uint8Array): number | undefined {
  return blankLineAt(bytes, 0);
}

/** `scan_blank_line(&bytes[i..])` without slicing. */
export function scanBlankLineAt(bytes: Uint8Array, i: number): number | undefined {
  return blankLineAt(bytes, i);
}

/** `scan_eol(&bytes[i..])` without slicing. */
export function scanEolAt(bytes: Uint8Array, i: number): number | undefined {
  return eolAt(bytes, i);
}

const NO_HRULE: ScanResult = { ok: false, value: 0 };

/** `scan_hrule(&bytes[i..])`, slicing only when the line could be one (the result is read only). */
export function scanHruleAt(bytes: Uint8Array, i: number): ScanResult {
  const c = bytes[i];
  if (bytes.length - i < 3 || !(c === 0x2a || c === 0x2d || c === 0x5f)) return NO_HRULE;
  return scanHrule(bytes.subarray(i));
}

/** `scan_atx_heading(&bytes[i..])`, slicing only after a `#`. */
export function scanAtxHeadingAt(bytes: Uint8Array, i: number): HeadingLevel | undefined {
  return bytes[i] === 0x23 ? scanAtxHeading(bytes.subarray(i)) : undefined;
}

/** `scan_code_fence(&bytes[i..])`, slicing only after a `` ` `` or `~`. */
export function scanCodeFenceAt(bytes: Uint8Array, i: number): [number, number] | undefined {
  const c = bytes[i];
  return c === 0x60 || c === 0x7e ? scanCodeFence(bytes.subarray(i)) : undefined;
}

/** `scan_setext_heading(&bytes[i..])`, slicing only after a `=` or `-`. */
export function scanSetextHeadingAt(bytes: Uint8Array, i: number): [number, HeadingLevel] | undefined {
  const c = bytes[i];
  return c === 0x3d || c === 0x2d ? scanSetextHeading(bytes.subarray(i)) : undefined;
}

export function scanNextline(bytes: Uint8Array): number {
  return nextlineAt(bytes, 0);
}

/** `scan_nextline(&bytes[i..])` without slicing. */
export function scanNextlineAt(bytes: Uint8Array, i: number): number {
  return nextlineAt(bytes, i);
}

// return: end byte for closing code fence, or None
// if the line is not a closing code fence
export function scanClosingCodeFence(bytes: Uint8Array, fenceChar: number, nFenceChar: number): number | undefined {
  if (bytes.length === 0) {
    return 0;
  }
  let i = 0;
  const numFenceCharsFound = chRepeatAt(bytes, i, fenceChar);
  if (numFenceCharsFound < nFenceChar) {
    return undefined;
  }
  i += numFenceCharsFound;
  const numTrailingSpaces = chRepeatAt(bytes, i, B_SPACE);
  i += numTrailingSpaces;
  return eolAt(bytes, i) === undefined ? undefined : i;
}

// return: end byte for closing metadata block, or None
// if the line is not a closing metadata block
export function scanClosingMetadataBlock(bytes: Uint8Array, fenceChar: number): number | undefined {
  let i = 0;
  let numFenceCharsFound = chRepeatAt(bytes, i, fenceChar);
  if (numFenceCharsFound !== 3) {
    // if YAML style metadata block the closing character can also be `.`
    if (fenceChar === 0x2d) {
      numFenceCharsFound = chRepeatAt(bytes, i, 0x2e);
      if (numFenceCharsFound !== 3) {
        return undefined;
      }
    } else {
      return undefined;
    }
  }
  i += numFenceCharsFound;
  const numTrailingSpaces = chRepeatAt(bytes, i, B_SPACE);
  i += numTrailingSpaces;
  return eolAt(bytes, i) === undefined ? undefined : i;
}

// returned pair is (number of bytes, number of spaces)
export function calcIndent(text: Uint8Array, max: number): [number, number] {
  let spaces = 0;
  let offset = 0;

  for (let i = 0; i < text.length; i++) {
    offset = i;
    const b = text[i] as number;
    if (b === B_SPACE) {
      spaces += 1;
      if (spaces === max) {
        break;
      }
    } else if (b === B_TAB) {
      const newSpaces = spaces + 4 - (spaces & 3);
      if (newSpaces > max) {
        break;
      }
      spaces = newSpaces;
    } else {
      break;
    }
  }

  return [offset, spaces];
}

/**
 * Scans an hrule opening sequence.
 *
 * When it finds an hrule, returns the line length, including the trailing newline.
 * Otherwise, returns the first offset in `data` before which no hrule can appear.
 */
export function scanHrule(bytes: Uint8Array): ScanResult {
  if (bytes.length < 3) {
    return { ok: false, value: 0 };
  }
  const c = bytes[0] as number;
  if (!(c === 0x2a || c === 0x2d || c === 0x5f)) {
    return { ok: false, value: 0 };
  }
  let n = 0;
  let i = 0;

  while (i < bytes.length) {
    const b = bytes[i] as number;
    if (b === B_NL || b === B_CR) {
      i += eolAt(bytes, i) ?? 0;
      break;
    } else if (b === c) {
      n += 1;
    } else if (b === B_SPACE || b === B_TAB) {
      // nothing
    } else {
      return { ok: false, value: i };
    }
    i += 1;
  }
  return n >= 3 ? { ok: true, value: i } : { ok: false, value: i };
}

/**
 * Scan an ATX heading opening sequence.
 *
 * Returns number of bytes in prefix and level.
 */
export function scanAtxHeading(data: Uint8Array): HeadingLevel | undefined {
  const level = chRepeatAt(data, 0, 0x23);
  const next = data[level];
  if (next === undefined || isAsciiWhitespace(next)) {
    return level >= 1 && level <= 6 ? (level as HeadingLevel) : undefined;
  }
  return undefined;
}

/**
 * Scan a setext heading underline.
 *
 * Returns number of bytes in line (including trailing newline) and level.
 */
export function scanSetextHeading(data: Uint8Array): [number, HeadingLevel] | undefined {
  const c = data[0];
  if (c === undefined) return undefined;
  let level: HeadingLevel;
  if (c === 0x3d) {
    level = 1;
  } else if (c === 0x2d) {
    level = 2;
  } else {
    return undefined;
  }
  let i = 1 + chRepeatAt(data, 1, c);
  const bl = blankLineAt(data, i);
  if (bl === undefined) return undefined;
  i += bl;
  return [i, level];
}

// returns number of bytes in line (including trailing
// newline) and column alignments
export function scanTableHead(data: Uint8Array): [number, Alignment[]] {
  let [i, spaces] = calcIndent(data, 4);
  if (spaces > 3 || i === data.length) {
    return [0, []];
  }
  const cols: Alignment[] = [];
  let activeCol: Alignment = "None";
  let startCol = true;
  let foundPipe = false;
  let foundHyphen = false;
  let foundHyphenInCol = false;
  if (data[i] === 0x7c) {
    i += 1;
    foundPipe = true;
  }
  while (i < data.length) {
    const n = eolAt(data, i);
    if (n !== undefined) {
      i += n;
      break;
    }
    const c = data[i] as number;
    if (c === B_SPACE) {
      // nothing
    } else if (c === 0x3a) {
      if (startCol && activeCol === "None") activeCol = "Left";
      else if (!startCol && activeCol === "Left") activeCol = "Center";
      else if (!startCol && activeCol === "None") activeCol = "Right";
      startCol = false;
    } else if (c === 0x2d) {
      startCol = false;
      foundHyphen = true;
      foundHyphenInCol = true;
    } else if (c === 0x7c) {
      startCol = true;
      foundPipe = true;
      cols.push(activeCol);
      activeCol = "None";
      if (!foundHyphenInCol) {
        // It isn't a table head if it has back-to-back pipes.
        return [0, []];
      }
      foundHyphenInCol = false;
    } else {
      // It isn't a table head if it has characters outside the allowed set.
      return [0, []];
    }
    i += 1;
  }

  if (!startCol) {
    cols.push(activeCol);
  }
  if (!foundPipe || !foundHyphen) {
    // It isn't a table head if it doesn't have a least one pipe or hyphen.
    // It's a list, a header, or a thematic break.
    return [0, []];
  }

  return [i, cols];
}

/**
 * Scan code fence.
 *
 * Returns number of bytes scanned and the char that is repeated to make the code fence.
 */
export function scanCodeFence(data: Uint8Array): [number, number] | undefined {
  const c = data[0];
  if (c === undefined) return undefined;
  if (!(c === 0x60 || c === 0x7e)) {
    return undefined;
  }
  const i = 1 + chRepeatAt(data, 1, c);
  if (i >= 3) {
    if (c === 0x60) {
      const end = i + nextlineAt(data, i);
      // Note: upstream was unsure this is correct.
      const bt = data.indexOf(0x60, i);
      if (bt >= 0 && bt < end) {
        return undefined;
      }
    }
    return [i, c];
  }
  return undefined;
}

/**
 * Scans a metadata block and returns its delimiter length (always 3) and character.
 *
 * EOF does not close a block; it must end with a closing sequence.
 * The block cannot be empty, and the line after it cannot be blank.
 */
export function scanMetadataBlock(
  data: Uint8Array,
  yamlStyleEnabled: boolean,
  plusesStyleEnabled: boolean,
): [number, number] | undefined {
  // Only if metadata blocks are enabled
  if (yamlStyleEnabled || plusesStyleEnabled) {
    const c = data[0];
    if (c === undefined) return undefined;
    if (!((c === 0x2d && yamlStyleEnabled) || (c === 0x2b && plusesStyleEnabled))) {
      return undefined;
    }
    const i = 1 + chRepeatAt(data, 1, c);
    // Only trailing spaces after the delimiters in the line
    const nextLine = nextlineAt(data, i);
    for (let k = i; k < i + nextLine; k++) {
      if (!isStdAsciiWhitespace(data[k] as number)) {
        return undefined;
      }
    }
    if (i === 3) {
      // Search the closing sequence
      let j = i;
      let firstLine = true;
      while (j < data.length) {
        j += nextlineAt(data, j);
        const rest = data.subarray(j);
        const closed = scanClosingMetadataBlock(rest, c) !== undefined;
        // The first line of the metadata block cannot be an empty line
        // nor the end of the block
        if (firstLine) {
          if (closed || blankLineAt(data, j) !== undefined) {
            return undefined;
          }
          firstLine = false;
        }
        if (closed) {
          return [i, c];
        }
      }
      return undefined;
    }
    return undefined;
  }
  return undefined;
}

export function scanBlockquoteStart(data: Uint8Array): number | undefined {
  if (data[0] === 0x3e) {
    const space = data[1] === B_SPACE ? 1 : 0;
    return 1 + space;
  }
  return undefined;
}

/** return number of bytes scanned, delimiter, start index, and indent */
export function scanListitem(bytes: Uint8Array): [number, number, number, number] | undefined {
  let c = bytes[0];
  if (c === undefined) return undefined;
  let w: number;
  let start: number;
  if (c === 0x2d || c === 0x2b || c === 0x2a) {
    w = 1;
    start = 0;
  } else if (c >= 0x30 && c <= 0x39) {
    const [length, st] = parseDecimal(bytes, 0, 9);
    c = bytes[length];
    if (c === undefined) return undefined;
    if (!(c === 0x2e || c === 0x29)) {
      return undefined;
    }
    w = length + 1;
    start = st;
  } else {
    return undefined;
  }
  // Note: scan_leading_whitespace instead of calc_indent would be more correct for tabs.
  let [postn, postindent] = calcIndent(bytes.subarray(w), 5);
  if (postindent === 0) {
    if (eolAt(bytes, w) === undefined) return undefined;
    postindent += 1;
  } else if (postindent > 4) {
    postn = 1;
    postindent = 1;
  }
  if (blankLineAt(bytes, w) !== undefined) {
    postn = 0;
    postindent = 1;
  }
  return [w + postn, c, start, w + postindent];
}

// returns (number of bytes, parsed decimal) of `bytes[from..]`
function parseDecimal(bytes: Uint8Array, from: number, limit: number): [number, number] {
  // limit <= 9 everywhere, so the value never overflows usize (nor loses precision)
  let count = 0;
  let acc = 0;
  while (count < limit && from + count < bytes.length) {
    const b = bytes[from + count] as number;
    if (!isDigit(b)) break;
    acc = acc * 10 + (b - 0x30);
    count++;
  }
  return [count, acc];
}

// returns (number of bytes, parsed hex) of `bytes[from..]`
function parseHex(bytes: Uint8Array, from: number, limit: number): [number, number] {
  let count = 0;
  let acc = 0;
  while (count < limit && from + count < bytes.length) {
    let c = bytes[from + count] as number;
    let digit: number;
    if (c >= 0x30 && c <= 0x39) {
      digit = c - 0x30;
    } else {
      // make lower case
      c |= 0x20;
      if (c >= 0x61 && c <= 0x66) {
        digit = c - 0x61 + 10;
      } else {
        break;
      }
    }
    acc = acc * 16 + digit;
    count++;
  }
  return [count, acc];
}

function charFromCodepoint(input: number): string | undefined {
  if (input === 0) {
    return undefined;
  }
  if (input > 0x10ffff || (input >= 0xd800 && input <= 0xdfff)) {
    return undefined;
  }
  return String.fromCodePoint(input);
}

// doesn't bother to check data[0] == '&'
export function scanEntity(bytes: Uint8Array): [number, string | undefined] {
  let end = 1;
  if (bytes[end] === 0x23 /* # */) {
    end += 1;
    let bytecount: number;
    let codepoint: number;
    if (end < bytes.length && ((bytes[end] as number) | 0x20) === 0x78) {
      end += 1;
      [bytecount, codepoint] = parseHex(bytes, end, 6);
    } else {
      [bytecount, codepoint] = parseDecimal(bytes, end, 7);
    }
    end += bytecount;
    if (bytecount === 0 || bytes[end] !== 0x3b) {
      return [0, undefined];
    }
    return [end + 1, charFromCodepoint(codepoint) ?? "\uFFFD"];
  }
  while (end < bytes.length && isAsciiAlphanumeric(bytes[end] as number)) end++;
  if (bytes[end] === 0x3b) {
    const value = getEntity(bytes.subarray(1, end));
    if (value !== undefined) {
      return [end + 1, value];
    }
  }
  return [0, undefined];
}

/**
 * `scan_entity` on a JS string at code-unit index `i`. Every unit it inspects is ASCII, and non-ASCII code
 * units never match, so the length equals the byte length of the UTF-8 form.
 */
function scanEntityStr(s: string, at: number): [number, string | undefined] {
  const len = s.length;
  let end = at + 1;
  if (end < len && s.charCodeAt(end) === 0x23) {
    end += 1;
    let count = 0;
    let acc = 0;
    if (end < len && (s.charCodeAt(end) | 0x20) === 0x78) {
      end += 1;
      while (count < 6 && end + count < len) {
        let c = s.charCodeAt(end + count);
        let digit: number;
        if (c >= 0x30 && c <= 0x39) {
          digit = c - 0x30;
        } else {
          c |= 0x20;
          if (c >= 0x61 && c <= 0x66) digit = c - 0x61 + 10;
          else break;
        }
        acc = acc * 16 + digit;
        count++;
      }
    } else {
      while (count < 7 && end + count < len) {
        const c = s.charCodeAt(end + count);
        if (!(c >= 0x30 && c <= 0x39)) break;
        acc = acc * 10 + (c - 0x30);
        count++;
      }
    }
    end += count;
    if (count === 0 || end >= len || s.charCodeAt(end) !== 0x3b) {
      return [0, undefined];
    }
    return [end + 1 - at, charFromCodepoint(acc) ?? "\uFFFD"];
  }
  while (end < len && isAsciiAlphanumeric(s.charCodeAt(end))) end++;
  if (end < len && s.charCodeAt(end) === 0x3b && end - at - 1 <= 32) {
    const value = getEntityStr(s.slice(at + 1, end));
    if (value !== undefined) {
      return [end + 1 - at, value];
    }
  }
  return [0, undefined];
}

const ENTITY_SCRATCH = new Uint8Array(40);

function getEntityStr(name: string): string | undefined {
  // name is ASCII alphanumeric
  for (let k = 0; k < name.length; k++) ENTITY_SCRATCH[k] = name.charCodeAt(k);
  return getEntity(ENTITY_SCRATCH.subarray(0, name.length));
}

export function scanWikilinkPipe(data: Uint8Array, startIx: number, len: number): [number, string] | undefined {
  const endIx = Math.min(startIx + len, data.length);
  let i = startIx;

  while (i < endIx) {
    if (data[i] === 0x7c) {
      return [i + 1, decodeRange(data, startIx, i)];
    }
    i += 1;
  }
  return undefined;
}

// note: dest returned is raw, still needs to be unescaped
// Open question: whether nested parens are really not allowed for refdefs.
// Performance note: this function could do its own unescaping.
export function scanLinkDest(data: Uint8Array, startIx: number, maxNext: number): [number, string] | undefined {
  const len = data.length;
  let i = startIx < len && data[startIx] === 0x3c ? 1 : 0;

  if (i !== 0) {
    // pointy links
    while (startIx + i < len) {
      const b = data[startIx + i] as number;
      if (b === B_NL || b === B_CR || b === 0x3c) {
        return undefined;
      } else if (b === 0x3e) {
        return [i + 1, decodeRange(data, startIx + 1, startIx + i)];
      } else if (b === 0x5c && startIx + i + 1 < len && isAsciiPunctuation(data[startIx + i + 1] as number)) {
        i += 1;
      }
      i += 1;
    }
    return undefined;
  }
  // non-pointy links
  let nest = 0;
  while (startIx + i < len) {
    const b = data[startIx + i] as number;
    if (b <= 0x20) {
      break;
    } else if (b === 0x28) {
      if (nest > maxNext) {
        return undefined;
      }
      nest += 1;
    } else if (b === 0x29) {
      if (nest === 0) {
        break;
      }
      nest -= 1;
    } else if (b === 0x5c && startIx + i + 1 < len && isAsciiPunctuation(data[startIx + i + 1] as number)) {
      i += 1;
    }
    i += 1;
  }
  if (nest !== 0) {
    return undefined;
  }
  return [i, decodeRange(data, startIx, startIx + i)];
}

/** Returns bytes scanned of the attribute name at `data[ix..]`. */
function scanAttributeName(data: Uint8Array, ix: number): number | undefined {
  const c = data[ix];
  if (c === undefined) return undefined;
  if (isAsciiAlpha(c) || c === 0x5f || c === 0x3a) {
    let j = ix + 1;
    while (j < data.length) {
      const d = data[j] as number;
      if (isAsciiAlphanumeric(d) || d === 0x5f || d === 0x2e || d === 0x3a || d === 0x2d) j++;
      else break;
    }
    return j - ix;
  }
  return undefined;
}

/** The `buffer` / `buffer_ix` pair of the html scanners: skipped ranges are recorded as byte ranges. */
interface HtmlBuffer {
  /** Pairs of `[start, end)` byte ranges of `data` copied into the buffer, in order. */
  ranges: number[];
  /** `buffer_ix`: index into `data` from which the next copy starts. */
  ix: number;
}

/**
 * Returns the index immediately following the attribute on success.
 * The argument `buffer.ix` refers to the index into `data` from which we
 * should copy into `buffer` when we find bytes to skip.
 */
function scanAttribute(
  data: Uint8Array,
  ixIn: number,
  newlineHandler: NewlineHandler,
  buffer: HtmlBuffer,
): number | undefined {
  const nameLen = scanAttributeName(data, ixIn);
  if (nameLen === undefined) return undefined;
  let ix: number | undefined = ixIn + nameLen;
  const ixAfterAttribute = ix;
  ix = scanWhitespaceWithNewlineHandlerWithoutBuffer(data, ix, newlineHandler);
  if (ix === undefined) return undefined;
  if (data[ix] === 0x3d) {
    ix = scanWhitespaceWithNewlineHandler(data, ixAfterAttribute, newlineHandler, buffer);
    if (ix === undefined) return undefined;
    ix += 1;
    ix = scanWhitespaceWithNewlineHandler(data, ix, newlineHandler, buffer);
    if (ix === undefined) return undefined;
    return scanAttributeValue(data, ix, newlineHandler, buffer);
  }
  // Leave whitespace for next attribute.
  return ixAfterAttribute;
}

/**
 * Scans whitespace. The newline handler decides how to handle newlines.
 * When bytes are skipped, the buffer receives all preceding bytes that were not skipped.
 */
function scanWhitespaceWithNewlineHandler(
  data: Uint8Array,
  iIn: number,
  newlineHandler: NewlineHandler,
  buffer: HtmlBuffer,
): number | undefined {
  let i = iIn;
  while (i < data.length) {
    if (!isAsciiWhitespace(data[i] as number)) {
      return i;
    }
    const eolBytes = eolAt(data, i);
    if (eolBytes !== undefined) {
      if (newlineHandler === undefined) return undefined;
      i += eolBytes;
      const skippedBytes = newlineHandler(data.subarray(i));

      if (skippedBytes > 0) {
        buffer.ranges.push(buffer.ix, i);
        buffer.ix = i + skippedBytes;
      }

      i += skippedBytes;
    } else {
      i += 1;
    }
  }

  return i;
}

/**
 * Scans whitespace and possible newlines according to the behavior defined
 * by the newline handler.
 *
 * Unlike `scanWhitespaceWithNewlineHandler`, this function doesn't
 * copy skipped data into a buffer. Typically, if this function
 * returns a value, a call to `scanWhitespaceWithNewlineHandler` will
 * soon follow.
 */
function scanWhitespaceWithNewlineHandlerWithoutBuffer(
  data: Uint8Array,
  iIn: number,
  newlineHandler: NewlineHandler,
): number | undefined {
  let i = iIn;
  while (i < data.length) {
    if (!isAsciiWhitespace(data[i] as number)) {
      return i;
    }
    const eolBytes = eolAt(data, i);
    if (eolBytes !== undefined) {
      if (newlineHandler === undefined) return undefined;
      i += eolBytes;
      const skippedBytes = newlineHandler(data.subarray(i));
      i += skippedBytes;
    } else {
      i += 1;
    }
  }

  return i;
}

/** Returns the index immediately following the attribute value on success. */
function scanAttributeValue(
  data: Uint8Array,
  iIn: number,
  newlineHandler: NewlineHandler,
  buffer: HtmlBuffer,
): number | undefined {
  let i = iIn;
  const b = data[i];
  if (b === undefined) return undefined;
  if (b === 0x22 || b === 0x27) {
    i += 1;
    while (i < data.length) {
      if (data[i] === b) {
        return i + 1;
      }
      const eolBytes = eolAt(data, i);
      if (eolBytes !== undefined) {
        if (newlineHandler === undefined) return undefined;
        i += eolBytes;
        const skippedBytes = newlineHandler(data.subarray(i));

        if (skippedBytes > 0) {
          buffer.ranges.push(buffer.ix, i);
          buffer.ix = i + skippedBytes;
        }
        i += skippedBytes;
      } else {
        i += 1;
      }
    }
    return undefined;
  }
  if (b === 0x20 || b === 0x3d || b === 0x3e || b === 0x3c || b === 0x60 || b === B_NL || b === B_CR) {
    return undefined;
  }
  // unquoted attribute value
  i += scanAttrValueChars(data, i);
  return i;
}

/** Remove backslash escapes and resolve entities. */
export function unescape(input: string, isInTable: boolean): string {
  // Patterns here are ASCII, and non-ASCII UTF-16 code units are >= 0x80.
  // Scanning code units therefore finds the same positions as scanning UTF-8 bytes.
  let result = "";
  let mark = 0;
  let i = 0;
  const len = input.length;
  while (i < len) {
    const c = input.charCodeAt(i);
    if (c === 0x5c && i + 1 < len) {
      const cx = input.charCodeAt(i + 1);
      // Tables are special, because they're parsed as-if the tables
      // were parsed in a discrete pass, changing `\|` to `|`, and then
      // passing the changed string to the inline parser.
      if (isInTable && cx === 0x5c && i + 2 < len && input.charCodeAt(i + 2) === 0x7c) {
        // even number of `\`s before pipe
        // odd number is handled in the normal way below
        result += input.slice(mark, i);
        mark = i + 2;
        i += 3;
      } else if (isAsciiPunctuation(cx)) {
        result += input.slice(mark, i);
        mark = i + 1;
        i += 2;
      } else {
        i += 1;
      }
    } else if (c === 0x26) {
      const [n, value] = scanEntityStr(input, i);
      if (value !== undefined) {
        result += input.slice(mark, i);
        result += value;
        i += n;
        mark = i;
      } else {
        i += 1;
      }
    } else if (c === B_CR) {
      result += input.slice(mark, i);
      i += 1;
      mark = i;
    } else {
      i += 1;
    }
  }
  if (mark === 0) {
    return input;
  }
  result += input.slice(mark);
  return result;
}

/** Assumes `data` is preceded by `<`. */
export function startsHtmlBlockType6(data: Uint8Array): boolean {
  const i = scanCh(data, 0x2f);
  let n = i;
  while (n < data.length && isAsciiAlphanumeric(data[n] as number)) n++;
  if (!isHtmlTag(data, i, n)) {
    return false;
  }
  // Starting condition says the next byte must be either a space, a tab,
  // the end of the line, the string >, or the string />
  if (n >= data.length) return true;
  const t = data[n] as number;
  return (
    t === B_SPACE ||
    t === B_TAB ||
    t === B_CR ||
    t === B_NL ||
    t === 0x3e ||
    (data.length - n >= 2 && t === 0x2f && data[n + 1] === 0x3e)
  );
}

/** `is_html_tag(&data[from..to])`. */
function isHtmlTag(data: Uint8Array, from: number, to: number): boolean {
  const tagLen = to - from;
  let lo = 0;
  let hi = HTML_TAGS.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const probe = HTML_TAGS[mid] as string;
    let ord = 0;
    const m = Math.min(probe.length, tagLen);
    for (let k = 0; k < m; k++) {
      // Probes contain lowercase letters only, so the comparison is case-insensitive.
      const a = probe.charCodeAt(k);
      const b = (data[from + k] as number) | 0x20;
      if (a !== b) {
        ord = a < b ? -1 : 1;
        break;
      }
    }
    if (ord === 0) ord = probe.length < tagLen ? -1 : probe.length > tagLen ? 1 : 0;
    if (ord === 0) return true;
    if (ord < 0) lo = mid + 1;
    else hi = mid;
  }
  return false;
}

/**
 * Assumes that `data` starts with `<`.
 * Returns the index into data directly after the html tag on success.
 */
export function scanHtmlType7(data: Uint8Array): number | undefined {
  // Block type html does not allow for newlines, so we
  // do not pass a newline handler.
  const r = scanHtmlBlockInner(data, undefined);
  if (r === undefined) return undefined;
  const i = r[1];
  if (blankLineAt(data, i) === undefined) return undefined;
  return i;
}

const EMPTY = new Uint8Array(0);

/**
 * Assumes `data` starts with `<`.
 * Returns the number of bytes scanned and the HTML on success.
 * When HTML spans multiple leaves, such as across blockquote lines, the assembled HTML is returned as a byte vector.
 * The buffer is empty when no bytes were skipped.
 */
export function scanHtmlBlockInner(data: Uint8Array, newlineHandler: NewlineHandler): [Uint8Array, number] | undefined {
  const buffer: HtmlBuffer = { ranges: [], ix: 0 };

  const closeTagBytes = data.length > 1 && data[1] === 0x2f ? 1 : 0;
  let l = 0;
  while (1 + closeTagBytes + l < data.length && isAsciiAlpha(data[1 + closeTagBytes + l] as number)) l++;
  if (l === 0) {
    return undefined;
  }
  let i = 1 + closeTagBytes + l;
  while (i < data.length && isAsciiLetterdigitdash(data[i] as number)) i++;

  if (closeTagBytes === 0) {
    for (;;) {
      const oldI = i;
      for (;;) {
        i += whitespaceNoNlAt(data, i);
        const eolBytes = eolAt(data, i);
        if (eolBytes !== undefined) {
          if (eolBytes === 0) {
            return undefined;
          }
          if (newlineHandler === undefined) return undefined;
          i += eolBytes;
          const skippedBytes = newlineHandler(data.subarray(i));

          if (skippedBytes > 0) {
            buffer.ranges.push(buffer.ix, i);
            i += skippedBytes;
            buffer.ix = i;
          }
        } else {
          break;
        }
      }
      const c = data[i];
      if (c === 0x2f || c === 0x3e) {
        break;
      }
      if (oldI === i) {
        // No whitespace, which is mandatory.
        return undefined;
      }
      const next = scanAttribute(data, i, newlineHandler, buffer);
      if (next === undefined) return undefined;
      i = next;
    }
  }

  i += whitespaceNoNlAt(data, i);

  if (closeTagBytes === 0) {
    i += i < data.length && data[i] === 0x2f ? 1 : 0;
  }

  if (data[i] !== 0x3e) {
    return undefined;
  }
  i += 1;
  if (buffer.ranges.length === 0) {
    return [EMPTY, i];
  }
  buffer.ranges.push(buffer.ix, i);
  let total = 0;
  for (let k = 0; k < buffer.ranges.length; k += 2) total += (buffer.ranges[k + 1] as number) - (buffer.ranges[k] as number);
  const out = new Uint8Array(total);
  let pos = 0;
  for (let k = 0; k < buffer.ranges.length; k += 2) {
    const a = buffer.ranges[k] as number;
    const b = buffer.ranges[k + 1] as number;
    out.set(data.subarray(a, b), pos);
    pos += b - a;
  }
  return [out, i];
}

/** Returns (next_byte_offset, uri, type) */
export function scanAutolink(text: Uint8Array, startIx: number): [number, string, LinkType] | undefined {
  const uri = scanUri(text, startIx);
  if (uri !== undefined) return [uri[0], uri[1], LinkType.Autolink];
  const email = scanEmail(text, startIx);
  if (email !== undefined) return [email[0], email[1], LinkType.Email];
  return undefined;
}

/** Returns (next_byte_offset, uri) */
function scanUri(text: Uint8Array, startIx: number): [number, string] | undefined {
  const len = text.length - startIx;

  // scheme's first byte must be an ascii letter
  if (len <= 0 || !isAsciiAlpha(text[startIx] as number)) {
    return undefined;
  }

  let i = 1;

  while (i < len) {
    const c = text[startIx + i] as number;
    i += 1;
    if (isAsciiAlphanumeric(c) || c === 0x2e || c === 0x2d || c === 0x2b) {
      // nothing
    } else if (c === 0x3a) {
      break;
    } else {
      return undefined;
    }
  }

  // scheme length must be between 2 and 32 characters long. scheme
  // must be followed by colon
  if (!(i >= 3 && i <= 33)) {
    return undefined;
  }

  while (i < len) {
    const b = text[startIx + i] as number;
    if (b === 0x3e) {
      return [startIx + i + 1, decodeRange(text, startIx, startIx + i)];
    }
    if (b <= 0x20 || b === 0x3c) {
      return undefined;
    }
    i += 1;
  }

  return undefined;
}

function isEmailLocalChar(c: number): boolean {
  if (isAsciiAlphanumeric(c)) return true;
  switch (c) {
    case 0x2e: // .
    case 0x21: // !
    case 0x23: // #
    case 0x24: // $
    case 0x25: // %
    case 0x26: // &
    case 0x27: // '
    case 0x2a: // *
    case 0x2b: // +
    case 0x2f: // /
    case 0x3d: // =
    case 0x3f: // ?
    case 0x5e: // ^
    case 0x5f: // _
    case 0x60: // `
    case 0x7b: // {
    case 0x7c: // |
    case 0x7d: // }
    case 0x7e: // ~
    case 0x2d: // -
      return true;
    default:
      return false;
  }
}

/** Returns (next_byte_offset, email). Exported for tests. */
export function scanEmail(text: Uint8Array, startIx: number): [number, string] | undefined {
  // using a regex library would be convenient, but doing it by hand is not too bad
  const len = text.length - startIx;
  const at = (k: number): number | undefined => (k < len ? text[startIx + k] : undefined);
  let i = 0;

  while (i < len) {
    const c = text[startIx + i] as number;
    i += 1;
    if (isEmailLocalChar(c)) {
      // nothing
    } else if (c === 0x40 && i > 1) {
      break;
    } else {
      return undefined;
    }
  }

  for (;;) {
    const labelStartIx = i;
    let freshLabel = true;

    while (i < len) {
      const c = text[startIx + i] as number;
      if (isAsciiAlphanumeric(c)) {
        // nothing
      } else if (c === 0x2d) {
        if (freshLabel) {
          return undefined;
        }
      } else {
        break;
      }
      freshLabel = false;
      i += 1;
    }

    if (i === labelStartIx || i - labelStartIx > 63 || at(i - 1) === 0x2d) {
      return undefined;
    }

    if (at(i) !== 0x2e) {
      break;
    }
    i += 1;
  }

  if (at(i) !== 0x3e) {
    return undefined;
  }

  return [startIx + i + 1, decodeRange(text, startIx, startIx + i)];
}

/**
 * Scan comment, declaration, or CDATA section, with initial "<!" already consumed.
 * Returns byte offset on match.
 */
export function scanInlineHtmlComment(bytes: Uint8Array, ixIn: number, scanGuard: HtmlScanGuard): number | undefined {
  let ix = ixIn;
  const c = bytes[ix];
  if (c === undefined) return undefined;
  ix += 1;
  // An HTML comment consists of `<!-->`, `<!--->`, or  `<!--`, a string of characters not
  // including the string `-->`, and `-->`.
  if (c === 0x2d && ix > scanGuard.comment) {
    // HTML comment needs two hyphens after the !.
    const d = bytes[ix];
    if (d === undefined) return undefined;
    if (d !== 0x2d) {
      return undefined;
    }
    // Yes, we're intentionally going backwards.
    // We want the cursor to point here:
    //
    //     <!--
    //       ^
    //
    // This way, the `<!-->` case is covered by the loop below.
    ix -= 1;

    for (;;) {
      const x = bytes.indexOf(0x2d, ix);
      if (x < 0) break;
      ix = x + 1;
      scanGuard.comment = ix;
      if (bytes[ix] === 0x2d && bytes[ix + 1] === 0x3e) {
        return ix + 2;
      }
    }
    return undefined;
  }
  // A CDATA section consists of the string `<![CDATA[`, a string of characters not
  // including the string `]]>`, and the string `]]>`.
  if (c === 0x5b && startsWithCdata(bytes, ix) && ix > scanGuard.cdata) {
    ix += 6;
    const x = bytes.indexOf(0x5d, ix);
    ix = x < 0 ? bytes.length : x;
    const closeBrackets = chRepeatAt(bytes, ix, 0x5d);
    ix += closeBrackets;

    if (closeBrackets === 0 || bytes[ix] !== 0x3e) {
      scanGuard.cdata = ix;
      return undefined;
    }
    return ix + 1;
  }
  // A declaration consists of the string `<!`, an ASCII letter, zero or more characters not
  // including the character >, and the character >.
  if (isAsciiAlpha(c) && ix > scanGuard.declaration) {
    const x = bytes.indexOf(0x3e, ix);
    ix = x < 0 ? bytes.length : x;
    if (bytes[ix] !== 0x3e) {
      scanGuard.declaration = ix;
      return undefined;
    }
    return ix + 1;
  }
  return undefined;
}

function startsWithCdata(bytes: Uint8Array, ix: number): boolean {
  const pat = "CDATA[";
  if (bytes.length - ix < pat.length) return false;
  for (let k = 0; k < pat.length; k++) if (bytes[ix + k] !== pat.charCodeAt(k)) return false;
  return true;
}

/**
 * Scan processing directive, with initial "<?" already consumed.
 * Returns the next byte offset on success.
 */
export function scanInlineHtmlProcessing(bytes: Uint8Array, ixIn: number, scanGuard: HtmlScanGuard): number | undefined {
  let ix = ixIn;
  if (ix <= scanGuard.processing) {
    return undefined;
  }
  for (;;) {
    const x = ix <= bytes.length ? bytes.indexOf(0x3f, ix) : -1;
    if (x < 0) break;
    ix = x + 1;
    if (bytes[ix] === 0x3e) {
      return ix + 1;
    }
  }
  scanGuard.processing = ix;
  return undefined;
}
