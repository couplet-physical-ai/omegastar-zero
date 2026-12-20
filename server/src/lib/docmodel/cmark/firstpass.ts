// pulldown-cmark 0.13.6 (MIT).
//
// The first pass resolves block structure and generates an AST. Items within a block
// form a linear chain, with potential inline markup identified.
//
// Input is represented as UTF-8 bytes, and offsets count bytes.
import {
  type Item,
  type ItemBody,
  IB,
  ListFlags,
  listItemBody,
  maybeCode,
  maybeEmphasis,
  maybeMath,
  shared,
  taskMarkerBody,
} from "./item.ts";
import { type HeadingLevel, type MetadataBlockKind, Options, has, hasGfmFootnotes } from "./lib.ts";
import { scanLinkLabelRest } from "./linklabel.ts";
import {
  Allocations,
  FootnoteDef,
  HeadingAttributes,
  LINK_MAX_NESTED_PARENS,
  LinkDef,
  scanContainers,
  treeAppendText as appendText,
  treeIsInTable as isInTable,
} from "./parse.ts";
import { isAsciiPunctuation, isPunctuation } from "./puncttable.ts";
import {
  LineStart,
  calcIndent,
  isAsciiWhitespace,
  isAsciiWhitespaceNoNl,
  scanAtxHeading,
  scanAtxHeadingAt,
  scanBlankLine,
  scanBlankLineAt,
  scanBlockquoteStart,
  scanCh,
  scanChRepeat,
  scanClosingCodeFence,
  scanClosingMetadataBlock,
  scanCodeFence,
  scanCodeFenceAt,
  scanEntity,
  scanEol,
  scanEolAt,
  scanHrule,
  scanHruleAt,
  scanHtmlType7,
  scanLinkDest,
  scanListitem,
  scanMetadataBlock,
  scanNextline,
  scanNextlineAt,
  scanRevWhile,
  scanSetextHeading,
  scanSetextHeadingAt,
  scanTableHead,
  scanWhitespaceNoNl,
  startsHtmlBlockType6,
  unescape,
} from "./scanners.ts";
import { ok as assert } from "node:assert";
import { Tree, type TreeIndex, truncateSiblings } from "./tree.ts";
import { isWhitespace } from "../rs.ts";

/** The bodies of blank list items and definitions (`indent: 0`), shared. */
const LIST_ITEM_0: ItemBody = listItemBody(0);
const DEFINITION_0: ItemBody = shared({ t: "DefinitionListDefinition", indent: 0 });

const DECODER = new TextDecoder();
const ENCODER = new TextEncoder();

function decode(bytes: Uint8Array, start: number, end: number): string {
  return DECODER.decode(bytes.subarray(start, end));
}

function unwrap<T>(v: T | undefined): T {
  assert(v !== undefined);
  return v;
}

/**
 * Runs the first pass, which resolves the block structure of the document,
 * and returns the resulting tree.
 */
export function runFirstPass(text: string, options: number, utf8?: Uint8Array): [Tree, Allocations] {
  // `utf8`: the UTF-8 bytes of `text` when the caller has them already.
  const bytes = utf8 ?? ENCODER.encode(text);
  // This is a very naive heuristic for the number of nodes
  // we'll need.
  const startCapacity = Math.max(128, Math.floor(bytes.length / 32));
  const lookupTable = createLut(options);
  const firstPass = new FirstPass(bytes, Tree.withCapacity(startCapacity), new Allocations(), options, lookupTable);
  return firstPass.run();
}

// Each level of brace nesting adds another entry to a hash table.
// To limit the amount of memory consumed, do not create a new brace
// context beyond some amount deep.
//
// There are actually two limits at play here: this one,
// and the one where the maximum amount of distinct contexts passes
// the 255 item limit imposed by using `u8`. When over 255 distinct
// contexts are created, it wraps around, while this one instead makes it
// saturate, which is a better behavior.
const MATH_BRACE_CONTEXT_MAX_NESTING = 25;

/** Scanning modes for `Parser`'s `parse_line` method. */
const enum TableParseMode {
  /** Inside a paragraph, scanning for table headers. */
  Scan,
  /** Inside a table. */
  Active,
  /** Inside a paragraph, not scanning for table headers. */
  Disabled,
}

/** Code point of the UTF-8 char starting at byte `i`, or -1 at the end of the input. */
function cpAt(b: Uint8Array, i: number): number {
  if (i >= b.length) return -1;
  const b0 = b[i] as number;
  if (b0 < 0x80) return b0;
  if (b0 < 0xe0) return ((b0 & 0x1f) << 6) | ((b[i + 1] as number) & 0x3f);
  if (b0 < 0xf0) return ((b0 & 0x0f) << 12) | (((b[i + 1] as number) & 0x3f) << 6) | ((b[i + 2] as number) & 0x3f);
  return (
    ((b0 & 0x07) << 18) |
    (((b[i + 1] as number) & 0x3f) << 12) |
    (((b[i + 2] as number) & 0x3f) << 6) |
    ((b[i + 3] as number) & 0x3f)
  );
}

/** Code point of the UTF-8 char ending right before byte `i` (`i > 0`). */
function cpBefore(b: Uint8Array, i: number): number {
  let j = i - 1;
  while (j > 0 && ((b[j] as number) & 0xc0) === 0x80) j--;
  return cpAt(b, j);
}

/** `char::is_whitespace` on a code point. */
function cpIsWhitespace(cp: number): boolean {
  if (cp < 0x80) return cp === 0x20 || (cp >= 0x09 && cp <= 0x0d);
  return isWhitespace(String.fromCodePoint(cp));
}

/** `is_punctuation` on a code point. */
function cpIsPunctuation(cp: number): boolean {
  if (cp < 0x80) return isAsciiPunctuation(cp);
  return isPunctuation(String.fromCodePoint(cp));
}

/** Byte-wise `str::contains` of an ASCII needle in `bytes[start..end]`. */
function bytesContain(bytes: Uint8Array, start: number, end: number, needle: Uint8Array): boolean {
  const n = needle.length;
  const first = needle[0] as number;
  outer: for (let i = start; i + n <= end; i++) {
    if (bytes[i] !== first) continue;
    for (let k = 1; k < n; k++) {
      if (bytes[i + k] !== needle[k]) continue outer;
    }
    return true;
  }
  return false;
}

/** `bytes[start..end].ends_with(b"|") && !ends_with(br"\|")`. */
function endsWithUnescapedPipe(bytes: Uint8Array, start: number, end: number): boolean {
  return end - start >= 1 && bytes[end - 1] === 0x7c && !(end - start >= 2 && bytes[end - 2] === 0x5c);
}

/** State for the first parsing pass. */
class FirstPass {
  text: Uint8Array;
  tree: Tree;
  beginListItem: number | undefined;
  lastLineBlank: boolean;
  allocs: Allocations;
  options: number;
  lookupTable: LookupTable;
  /** Math environment brace nesting. */
  braceContextStack: number[];
  braceContextNext: number;

  constructor(text: Uint8Array, tree: Tree, allocs: Allocations, options: number, lookupTable: LookupTable) {
    this.text = text;
    this.tree = tree;
    this.beginListItem = undefined;
    this.lastLineBlank = false;
    this.allocs = allocs;
    this.options = options;
    this.lookupTable = lookupTable;
    this.braceContextNext = 0;
    this.braceContextStack = [];
  }

  run(): [Tree, Allocations] {
    let ix = 0;
    while (ix < this.text.length) {
      ix = this.parseBlock(ix);
    }
    while (this.tree.spineLen() > 0) {
      this.pop(ix);
    }
    return [this.tree, this.allocs];
  }

  /** Returns offset after block. */
  parseBlock(startIx_: number): number {
    let startIx = startIx_;
    const bytes = this.text;
    let lineStart = new LineStart(bytes, startIx);

    // math spans and their braces are tracked only within a single block
    this.braceContextStack.length = 0;
    this.braceContextNext = 0;

    const i = scanContainers(this.tree, lineStart, this.options, true);
    for (let k = i, n = this.tree.spineLen(); k < n; k++) {
      this.pop(startIx);
    }

    if (has(this.options, Options.ENABLE_OLD_FOOTNOTES)) {
      // finish footnote if it's still open and was preceded by blank line
      const nodeIx = this.tree.peekUp();
      if (nodeIx !== undefined) {
        if (this.tree.body(nodeIx).t === "FootnoteDefinition") {
          if (this.lastLineBlank) {
            this.pop(startIx);
          }
        }
      }
    }

    // Process new containers
    for (;;) {
      const save = lineStart.clone();
      const outerIndent = lineStart.scanSpaceUpto(4);
      if (outerIndent >= 4) {
        lineStart = save;
        break;
      }
      if (has(this.options, Options.ENABLE_FOOTNOTES)) {
        // Footnote definitions
        const containerStart = startIx + lineStart.bytesScanned();
        const bytecount = this.parseFootnote(containerStart);
        if (bytecount !== undefined) {
          startIx = containerStart + bytecount;
          if (has(this.options, Options.ENABLE_OLD_FOOTNOTES)) {
            // gfm footnotes need indented, but old footnotes don't
            // handle this, old footnotes treat the next line as part of the current line
            startIx += scanBlankLineAt(bytes, startIx) ?? 0;
          }
          lineStart = new LineStart(bytes, startIx);
          continue;
        }
      }
      const containerStart = startIx + lineStart.bytesScanned();
      const listMarker = lineStart.scanListMarkerWithIndent(outerIndent);
      if (listMarker !== undefined) {
        const [ch, index, indent] = listMarker;
        const afterMarkerIndex = startIx + lineStart.bytesScanned();
        this.continueList(containerStart - outerIndent, ch, index);
        this.tree.appendItem(containerStart - outerIndent, afterMarkerIndex, listItemBody(indent));
        this.tree.push();
        const n = scanBlankLineAt(bytes, afterMarkerIndex);
        if (n !== undefined) {
          this.beginListItem = afterMarkerIndex + n;
          return afterMarkerIndex + n;
        }
        if (has(this.options, Options.ENABLE_TASKLISTS)) {
          const isChecked = lineStart.scanTaskListMarker();
          if (isChecked !== undefined) {
            const taskListMarker: Item = {
              start: afterMarkerIndex,
              end: startIx + lineStart.bytesScanned(),
              body: taskMarkerBody(isChecked),
            };
            const n2 = scanBlankLineAt(bytes, taskListMarker.end);
            if (n2 !== undefined) {
              const end = taskListMarker.end;
              this.tree.append(taskListMarker);
              this.beginListItem = end + n2;
              return end + n2;
            } else {
              lineStart.scanAllSpace();
              const ix = startIx + lineStart.bytesScanned();
              return this.parseParagraph(ix, taskListMarker);
            }
          }
        }
        continue;
      }

      // Definition list definition marker.
      let defIndent: number | undefined;
      let defChild: TreeIndex | undefined;
      let defIx: TreeIndex | undefined;
      if (has(this.options, Options.ENABLE_DEFINITION_LIST)) {
        const cur = this.tree.cur();
        if (cur !== undefined) {
          const t = this.tree.body(cur).t;
          if (
            t === "Paragraph" ||
            t === "TightParagraph" ||
            t === "MaybeDefinitionListTitle" ||
            t === "DefinitionListDefinition"
          ) {
            const ind = lineStart.scanDefinitionListDefinitionMarkerWithIndent(outerIndent);
            if (ind !== undefined) {
              defIndent = ind;
              defChild = this.tree.child(cur);
              defIx = cur;
            }
          }
        }
      }
      if (defIndent !== undefined && defIx !== undefined) {
        const tree = this.tree;
        switch (tree.body(defIx).t) {
          case "Paragraph":
          case "TightParagraph": {
            tree.setBody(defIx, { t: "DefinitionList", flags: ListFlags.IS_TIGHT });
            const start = tree.start(defIx);
            const end = tree.end(defIx);
            const listIdx = unwrap(this.tree.cur());
            const titleIdx = this.tree.createNodeItem(
              start,
              end, // will get updated later if item not empty
              IB.DefinitionListTitle,
            );
            this.tree.setChild(titleIdx, defChild);
            this.tree.setChild(listIdx, titleIdx);
            this.tree.push();
            break;
          }
          case "MaybeDefinitionListTitle":
            tree.setBody(defIx, IB.DefinitionListTitle);
            break;
          case "DefinitionListDefinition":
            break;
          default:
            throw new Error("internal error: entered unreachable code");
        }
        const afterMarkerIndex = startIx + lineStart.bytesScanned();
        // `outer_indent` counts columns, not bytes.
        // Subtracting it from a byte offset can split a multibyte character.
        this.tree.appendItem(startIx + save.bytesScanned(), afterMarkerIndex, { t: "DefinitionListDefinition", indent: defIndent });
        const up = this.tree.peekUp();
        if (up !== undefined) {
          const upBody = this.tree.body(up);
          if (upBody.t === "DefinitionList") {
            if (this.lastLineBlank) {
              upBody.flags &= ~ListFlags.IS_TIGHT;
              this.lastLineBlank = false;
            }
          }
        }
        this.tree.push();
        const n = scanBlankLineAt(bytes, afterMarkerIndex);
        if (n !== undefined) {
          this.beginListItem = afterMarkerIndex + n;
          return afterMarkerIndex + n;
        }
      } else if (lineStart.scanBlockquoteMarker()) {
        const kind = has(this.options, Options.ENABLE_GFM) ? lineStart.scanBlockquoteTag() : undefined;
        this.finishList(startIx);
        this.tree.appendItem(containerStart, 0, { t: "BlockQuote", kind });
        this.tree.push();
        if (kind !== undefined) {
          // The blockquote tag consumes the rest of this line.
          // Rescan the next line's container markers, stopping if any cannot be matched.
          const ix = startIx + lineStart.bytesScanned();
          const lazyLineStart = new LineStart(bytes, ix);
          const treePosition = scanContainers(this.tree, lazyLineStart, this.options, false);
          const currentContainer = treePosition === this.tree.spineLen();
          if (
            !lazyLineStart.scanSpace(4) &&
            this.scanParagraphInterrupt(
              bytes.subarray(ix + lazyLineStart.bytesScanned()),
              currentContainer,
              treePosition,
            )
          ) {
            return ix;
          } else {
            // blockquote tags act as if they were nested in a paragraph
            // so you can lazily continue the imaginary paragraph off of them
            lineStart = lazyLineStart;
            lineStart.scanAllSpace();
            startIx = ix;
            break;
          }
        }
      } else {
        lineStart = save;
        break;
      }
    }

    let ix = startIx + lineStart.bytesScanned();

    const blank = scanBlankLineAt(bytes, ix);
    if (blank !== undefined) {
      const nodeIx = this.tree.peekUp();
      if (nodeIx !== undefined) {
        const body = this.tree.body(nodeIx);
        if (body.t === "BlockQuote") {
          // nothing
        } else if (
          (body.t === "ListItem" || body.t === "DefinitionListDefinition") &&
          this.beginListItem !== undefined
        ) {
          this.lastLineBlank = true;
          // The list can continue across any number of blank lines.
          // It cannot nest other content, so do not subtract its indentation from the line start.
          this.tree.setBody(nodeIx, body.t === "ListItem" ? LIST_ITEM_0 : DEFINITION_0);
        } else {
          this.lastLineBlank = true;
        }
      } else {
        this.lastLineBlank = true;
      }
      return ix + blank;
    }

    // Save `remaining_space` here to avoid needing to backtrack `line_start` for HTML blocks
    const remainingSpace = lineStart.remainingSpace();

    const indent = lineStart.scanSpaceUpto(4);
    if (indent === 4) {
      this.finishList(startIx);
      const ix2 = startIx + lineStart.bytesScanned();
      const remainingSpace2 = lineStart.remainingSpace();
      return this.parseIndentedCodeBlock(ix2, remainingSpace2);
    }

    ix = startIx + lineStart.bytesScanned();

    // metadata blocks cannot be indented
    if (indent === 0) {
      const yaml = has(this.options, Options.ENABLE_YAML_STYLE_METADATA_BLOCKS);
      const pluses = has(this.options, Options.ENABLE_PLUSES_DELIMITED_METADATA_BLOCKS);
      // `scan_metadata_block` finds nothing when both kinds are off: skip the slice then
      const meta = yaml || pluses ? scanMetadataBlock(bytes.subarray(ix), yaml, pluses) : undefined;
      if (meta !== undefined) {
        this.finishList(startIx);
        return this.parseMetadataBlock(ix, meta[1]);
      }
    }

    // HTML Blocks
    if (bytes[ix] === 0x3c /* < */) {
      // Types 1-5 are all detected by one function and all end with the same
      // pattern
      const htmlEndTag = getHtmlEndTag(bytes.subarray(ix + 1));
      if (htmlEndTag !== undefined) {
        this.finishList(startIx);
        return this.parseHtmlBlockType1To5(ix, htmlEndTag, remainingSpace, indent);
      }

      // Detect type 6
      if (startsHtmlBlockType6(bytes.subarray(ix + 1))) {
        this.finishList(startIx);
        return this.parseHtmlBlockType6Or7(ix, remainingSpace, indent);
      }

      // Detect type 7
      if (scanHtmlType7(bytes.subarray(ix)) !== undefined) {
        this.finishList(startIx);
        return this.parseHtmlBlockType6Or7(ix, remainingSpace, indent);
      }
    }

    const hrule = scanHruleAt(bytes, ix);
    if (hrule.ok) {
      this.finishList(startIx);
      return this.parseHrule(hrule.value, ix);
    }

    const atxSize = scanAtxHeadingAt(bytes, ix);
    if (atxSize !== undefined) {
      this.finishList(startIx);
      return this.parseAtxHeading(ix, atxSize);
    }

    const fence = scanCodeFenceAt(bytes, ix);
    if (fence !== undefined) {
      const [n, fenceCh] = fence;
      this.finishList(startIx);
      return this.parseFencedCodeBlock(ix, indent, fenceCh, n);
    }

    // parse refdef
    for (;;) {
      const refdef = this.parseRefdefTotal(startIx + lineStart.bytesScanned());
      if (refdef === undefined) break;
      const [bytecount, label, linkDef] = refdef;
      this.allocs.refdefs.entryOrInsert(label, linkDef);
      const containerStart = startIx + lineStart.bytesScanned();
      let ix3 = containerStart + bytecount;
      // Refdefs act as if they were contained within a paragraph, for purposes of lazy
      // continuations. For example:
      //
      // ```
      // > [foo]: http://example.com
      // bar
      // ```
      //
      // is equivalent to
      //
      // ```
      // > bar
      //
      // [foo]: http://example.com
      // ```
      const nl = scanBlankLineAt(bytes, ix3);
      if (nl !== undefined) {
        ix3 += nl;
      } else {
        this.finishList(startIx);
        return ix3;
      }
      const lazyLineStart = this.scanNextLineOrLazyContinuation(bytes.subarray(ix3));
      if (lazyLineStart !== undefined) {
        lineStart = lazyLineStart;
        startIx = ix3;
      } else {
        this.finishList(startIx);
        return ix3;
      }
    }

    ix = startIx + lineStart.bytesScanned();

    return this.parseParagraph(ix, undefined);
  }

  /**
   * footnote definitions and GFM quote markers can be "interrupted"
   * like paragraphs, but otherwise can't have other blocks after them.
   *
   * Call this at the end of the line to parse that. If it succeeeds,
   * this returns the LineStart for the new line.
   */
  scanNextLineOrLazyContinuation(bytes: Uint8Array): LineStart | undefined {
    const lineStart = new LineStart(bytes);
    const treePosition = scanContainers(this.tree, lineStart, this.options, false);
    const currentContainer = treePosition === this.tree.spineLen();
    if (
      (!lineStart.scanSpace(4) &&
        this.scanParagraphInterrupt(bytes.subarray(lineStart.bytesScanned()), currentContainer, treePosition)) ||
      scanBlankLine(bytes.subarray(lineStart.bytesScanned())) !== undefined
    ) {
      return undefined;
    } else {
      lineStart.scanAllSpace();
      return lineStart;
    }
  }

  /**
   * Returns the offset of the first line after the table.
   * Assumptions: current focus is a table element and the table header
   * matches the separator line (same number of columns).
   */
  parseTable(tableCols: number, headStart: number, bodyStart: number): number | undefined {
    // filled empty cells are limited to protect against quadratic growth
    // https://github.com/raphlinus/pulldown-cmark/issues/832
    const missingEmptyCells = { n: 0 };
    // parse header. this shouldn't fail because we made sure the table header is ok
    const head = this.parseTableRowInner(headStart, tableCols, missingEmptyCells);
    if (head === undefined) return undefined;
    const theadIx = head[1];
    this.tree.setBody(theadIx, IB.TableHead);

    // parse body
    let ix = bodyStart;
    for (;;) {
      const row = this.parseTableRow(ix, tableCols, missingEmptyCells);
      if (row === undefined) break;
      ix = row[0];
    }

    this.pop(ix);
    return ix;
  }

  /**
   * Call this when containers are taken care of.
   * Returns bytes scanned, row_ix
   */
  parseTableRowInner(
    ix_: number,
    rowCells: number,
    missingEmptyCells: { n: number },
  ): [number, TreeIndex] | undefined {
    // Limit to prevent a malicious input from causing a denial of service.
    const MAX_AUTOCOMPLETED_CELLS = 1 << 18; // = 0x40000

    let ix = ix_;
    const bytes = this.text;
    let cells = 0;
    let finalCellIx: TreeIndex | undefined;

    const oldCur = this.tree.cur();
    const rowIx = this.tree.appendItem(ix, 0, IB.TableRow);
    this.tree.push();

    for (;;) {
      ix += scanCh(bytes.subarray(ix), 0x7c /* | */);
      const startIx = ix;
      ix += scanWhitespaceNoNl(bytes.subarray(ix));

      const eolBytes = scanEolAt(bytes, ix);
      if (eolBytes !== undefined) {
        ix += eolBytes;
        break;
      }

      const cellIx = this.tree.appendItem(startIx, ix, IB.TableCell);
      this.tree.push();
      const [nextIx] = this.parseLine(ix, undefined, TableParseMode.Active);

      this.tree.setEnd(cellIx, nextIx);
      this.tree.pop();

      ix = nextIx;
      cells += 1;

      if (cells === rowCells) {
        finalCellIx = cellIx;
      }
    }

    if (oldCur !== undefined && cells === 0) {
      this.pop(ix);
      this.tree.setNext(oldCur, undefined);
      return undefined;
    }

    // fill empty cells if needed
    // note: this is where GFM and commonmark-extra diverge. we follow
    // GFM here
    for (let k = cells; k < rowCells; k++) {
      if (missingEmptyCells.n >= MAX_AUTOCOMPLETED_CELLS) {
        return undefined;
      }
      missingEmptyCells.n += 1;
      this.tree.appendItem(ix, ix, IB.TableCell);
    }

    // drop excess cells
    if (finalCellIx !== undefined) {
      this.tree.setNext(finalCellIx, undefined);
    }

    this.pop(ix);

    return [ix, rowIx];
  }

  /** Returns first offset after the row and the tree index of the row. */
  parseTableRow(ix_: number, rowCells: number, missingEmptyCells: { n: number }): [number, TreeIndex] | undefined {
    let ix = ix_;
    const bytes = this.text;
    const lineStart = new LineStart(bytes, ix);
    const treePosition = scanContainers(this.tree, lineStart, this.options, false);
    const currentContainer = treePosition === this.tree.spineLen();
    if (!currentContainer) {
      return undefined;
    }
    lineStart.scanAllSpace();
    ix += lineStart.bytesScanned();
    if (
      scanParagraphInterruptNoTable(
        bytes.subarray(ix),
        currentContainer,
        has(this.options, Options.ENABLE_FOOTNOTES),
        has(this.options, Options.ENABLE_DEFINITION_LIST),
        this.tree,
        treePosition,
      )
    ) {
      return undefined;
    }

    return this.parseTableRowInner(ix, rowCells, missingEmptyCells);
  }

  /** Returns offset of line start after paragraph. */
  parseParagraph(startIx: number, tasklistMarker: Item | undefined): number {
    let body: ItemBody;
    const up = this.tree.peekUp();
    if (up !== undefined && this.tree.body(up).t === "DefinitionList") {
      const cur = this.tree.cur();
      if (cur === undefined || this.tree.body(cur).t === "DefinitionListDefinition") {
        // blank lines between the previous definition and this one don't count
        this.lastLineBlank = false;
        body = IB.MaybeDefinitionListTitle;
      } else {
        this.finishList(startIx);
        body = IB.Paragraph;
      }
    } else {
      this.finishList(startIx);
      body = IB.Paragraph;
    }
    const isMaybeTitle = body.t === "MaybeDefinitionListTitle";
    const nodeIx = this.tree.append({
      start: startIx,
      end: 0, // will get set later
      body,
    });
    this.tree.push();

    if (tasklistMarker !== undefined) {
      this.tree.append(tasklistMarker);
    }

    const bytes = this.text;
    let ix = startIx;
    for (;;) {
      const scanMode =
        has(this.options, Options.ENABLE_TABLES) && ix === startIx ? TableParseMode.Scan : TableParseMode.Disabled;
      const [nextIx, brk] = this.parseLine(ix, undefined, scanMode);

      // break out when we find a table
      if (brk !== undefined && brk.body.t === "Table") {
        const alignmentIx = brk.body.alignment;
        const tableCols = this.allocs.alignment(alignmentIx).length;
        this.tree.setBody(nodeIx, { t: "Table", alignment: alignmentIx });
        // this clears out any stuff we may have appended - but there may
        // be a cleaner way
        this.tree.setChild(nodeIx, undefined);
        this.tree.pop();
        if (isMaybeTitle) {
          this.finishList(ix);
        }
        this.tree.push();
        const tableEnd = this.parseTable(tableCols, ix, nextIx);
        if (tableEnd !== undefined) {
          return tableEnd;
        }
      }

      ix = nextIx;
      const lineStart = new LineStart(bytes, ix);
      const treePosition = scanContainers(this.tree, lineStart, this.options, false);
      const currentContainer = treePosition === this.tree.spineLen();
      const trailingBackslashPos =
        brk !== undefined && brk.body.t === "HardBreak" && brk.body.backslash && bytes[brk.start] === 0x5c
          ? brk.start
          : undefined;
      if (!lineStart.scanSpace(4)) {
        const ixNew = ix + lineStart.bytesScanned();
        if (currentContainer) {
          const ixSetext = this.parseSetextHeading(ixNew, nodeIx, trailingBackslashPos !== undefined);
          if (ixSetext !== undefined) {
            if (trailingBackslashPos !== undefined) {
              appendText(this.tree, trailingBackslashPos, trailingBackslashPos + 1, false);
            }
            this.pop(ixSetext);
            if (isMaybeTitle) {
              this.finishList(ix);
            }
            return ixSetext;
          }
        }
        // first check for non-empty lists, then for other interrupts
        const suffix = bytes.subarray(ixNew);
        if (this.scanParagraphInterrupt(suffix, currentContainer, treePosition)) {
          if (trailingBackslashPos !== undefined) {
            appendText(this.tree, trailingBackslashPos, trailingBackslashPos + 1, false);
          }
          break;
        }
      }
      lineStart.scanAllSpace();
      if (lineStart.isAtEol()) {
        if (trailingBackslashPos !== undefined) {
          appendText(this.tree, trailingBackslashPos, trailingBackslashPos + 1, false);
        }
        break;
      }
      ix = nextIx + lineStart.bytesScanned();
      if (brk !== undefined) {
        this.tree.append(brk);
      }
    }

    this.pop(ix);
    return ix;
  }

  /** Returns end ix of setext_heading on success. */
  parseSetextHeading(ix: number, nodeIx: TreeIndex, hasTrailingContent: boolean): number | undefined {
    const bytes = this.text;
    const setext = scanSetextHeadingAt(bytes, ix);
    if (setext === undefined) return undefined;
    const [n, level] = setext;
    let attrs: HeadingAttributes | undefined;

    const curIx = this.tree.cur();
    if (curIx !== undefined) {
      const parentIx = unwrap(this.tree.peekUp());
      const headerStart = this.tree.start(parentIx);
      // Note that `self.tree[parent_ix].item.end` might be zero at this point.
      // Use the end position of the current node (i.e. the last known child
      // of the parent) instead.
      const headerEnd = this.tree.end(curIx);

      // extract the trailing attribute block
      const [contentEnd, attrs_] = this.extractAndParseHeadingAttributeBlock(headerStart, headerEnd);
      attrs = attrs_;

      // strip trailing whitespace
      let newEnd: number;
      if (hasTrailingContent) {
        newEnd = contentEnd;
      } else {
        let lastLineStart = headerStart;
        if (attrs !== undefined) {
          for (;;) {
            const nextLineStart = lastLineStart + scanNextline(bytes.subarray(lastLineStart, contentEnd));
            if (nextLineStart >= contentEnd) {
              break;
            }
            const lineStart = new LineStart(bytes.subarray(nextLineStart, contentEnd));
            if (scanContainers(this.tree, lineStart, this.options, false) !== this.tree.spineLen()) {
              break;
            }
            lastLineStart = nextLineStart + lineStart.bytesScanned();
          }
        }
        const trailingWs = scanRevWhile(bytes.subarray(lastLineStart, contentEnd), isAsciiWhitespaceNoNl);
        newEnd = contentEnd - trailingWs;
      }

      if (attrs !== undefined) {
        // remove trailing block attributes
        truncateSiblings(this.tree, newEnd);
      }

      const curIx2 = this.tree.cur();
      if (curIx2 !== undefined) {
        this.tree.setEnd(curIx2, newEnd);
      }
    }

    this.tree.setBody(nodeIx, {
      t: "Heading",
      level,
      heading: attrs !== undefined ? this.allocs.allocateHeading(attrs) : undefined,
    });

    return ix + n;
  }

  /**
   * Parse a line of input, appending text and items to tree.
   *
   * Returns: index after line and an item representing the break.
   */
  parseLine(start: number, end: number | undefined, mode: TableParseMode): [number, Item | undefined] {
    const text = this.text;
    const bytes = end !== undefined ? text.subarray(0, end) : text;
    const bytesLen = bytes.length;
    const tree = this.tree;
    const lut = this.lookupTable;
    let pipes = 0;
    let lastPipeIx = start;
    let beginText = start;
    let backslashEscaped = false;

    // `iterate_special_bytes` with the callback inlined: `skip` is `ContinueAndSkip(skip)`,
    // a `return` is `BreakAtWith`.
    let finalIx = -1;
    let brk: Item | undefined;
    let ix = start;
    scan: while (ix < bytesLen) {
      const byte = bytes[ix] as number;
      if (lut[byte] !== 1) {
        ix += 1;
        continue;
      }
      let skip = 0;
      switch (byte) {
        case 0x0a: // \n
        case 0x0d: {
          // \r
          if (mode === TableParseMode.Active) {
            finalIx = ix;
            brk = undefined;
            break scan;
          }

          let i = ix;
          const eolBytes = unwrap(scanEolAt(bytes, ix));

          const endIx = ix + eolBytes;
          let trailingBackslashes = 0;
          while (trailingBackslashes < ix && bytes[ix - 1 - trailingBackslashes] === 0x5c) trailingBackslashes++;
          if (trailingBackslashes % 2 === 1 && endIx < bytesLen) {
            i -= 1;
            appendText(tree, beginText, i, backslashEscaped);
            backslashEscaped = false;
            finalIx = endIx;
            brk = { start: i, end: endIx, body: HARD_BREAK_BACKSLASH };
            break scan;
          }

          if (mode === TableParseMode.Scan && pipes > 0) {
            const nextLineIx = ix + eolBytes;
            const lineStart = new LineStart(bytes, nextLineIx);
            if (scanContainers(tree, lineStart, this.options, false) === tree.spineLen()) {
              const tableHeadIx = nextLineIx + lineStart.bytesScanned();
              const [tableHeadBytes, alignment] = scanTableHead(bytes.subarray(tableHeadIx));

              if (tableHeadBytes > 0) {
                // computing header count from number of pipes
                const headerCount = countHeaderCols(bytes, pipes, start, lastPipeIx);

                // make sure they match the number of columns we find in separator line
                if (alignment.length === headerCount) {
                  const alignmentIx = this.allocs.allocateAlignment(alignment);
                  const endIx2 = tableHeadIx + tableHeadBytes;
                  finalIx = endIx2;
                  brk = {
                    start: i,
                    end: endIx2, // must update later
                    body: { t: "Table", alignment: alignmentIx },
                  };
                  break scan;
                }
              }
            }
          }

          let trailingWhitespace = 0;
          while (trailingWhitespace < ix && isAsciiWhitespaceNoNl(bytes[ix - 1 - trailingWhitespace] as number)) {
            trailingWhitespace++;
          }
          if (trailingWhitespace >= 2) {
            i -= trailingWhitespace;
            appendText(tree, beginText, i, backslashEscaped);
            backslashEscaped = false;
            finalIx = endIx;
            brk = { start: i, end: endIx, body: HARD_BREAK_SPACES };
            break scan;
          }

          appendText(tree, beginText, ix - trailingWhitespace, backslashEscaped);
          backslashEscaped = false;

          finalIx = endIx;
          brk = { start: i, end: endIx, body: IB.SoftBreak };
          break scan;
        }
        case 0x5c: {
          // \
          if (ix + 1 < bytesLen && isAsciiPunctuation(bytes[ix + 1] as number)) {
            appendText(tree, beginText, ix, backslashEscaped);
            if (bytes[ix + 1] === 0x60 /* ` */) {
              const count = 1 + scanChRepeat(bytes.subarray(ix + 2), 0x60);
              tree.appendItem(ix + 1, ix + count + 1, maybeCode(count, true));
              beginText = ix + 1 + count;
              backslashEscaped = false;
              skip = count;
            } else if (bytes[ix + 1] === 0x7c /* | */ && mode === TableParseMode.Active) {
              // Table parsing treats backslash-escaped pipes separately from ordinary backslash escapes.
              // Inline analysis treats the backslash as removed by a separate pass.
              beginText = ix + 1;
              backslashEscaped = false;
              skip = 1;
            } else if (
              ix + 2 < bytesLen &&
              bytes[ix + 1] === 0x5c &&
              bytes[ix + 2] === 0x7c &&
              mode === TableParseMode.Active
            ) {
              // To parse `\\|`, discard the backslashes and parse the `|` that follows it.
              beginText = ix + 2;
              backslashEscaped = true;
              skip = 2;
            } else {
              beginText = ix + 1;
              backslashEscaped = true;
              skip = 1;
            }
          }
          break;
        }
        case 0x2a: // *
        case 0x5f: // _
        case 0x7e: // ~
        case 0x5e: {
          // ^
          const c = byte;
          // `string_suffix` is `&self.text[ix..]`: the whole text, not the `end`-bounded slice.
          let count = 1;
          while (ix + count < text.length && text[ix + count] === c) count++;
          const canOpen = delimRunCanOpen(text, start, ix, count, mode);
          const canClose = delimRunCanClose(text, start, ix, count, mode);
          const isValidSeq = c !== 0x7e || count <= 2 || (c === 0x7e && count === 2);

          if ((canOpen || canClose) && isValidSeq) {
            appendText(tree, beginText, ix, backslashEscaped);
            backslashEscaped = false;
            for (let k = 0; k < count; k++) {
              tree.appendItem(ix + k, ix + k + 1, maybeEmphasis(count - k, canOpen, canClose));
            }
            beginText = ix + count;
          }
          skip = count - 1;
          break;
        }
        case 0x24: {
          // $
          const canOpen = !(ix + 1 >= bytesLen || isAsciiWhitespace(bytes[ix + 1] as number));
          const canClose = ix > start && !(ix === 0 || isAsciiWhitespace(bytes[ix - 1] as number));

          // 0xFF marks the root brace context. Using `None` would require an `Option<u8>`, which takes more space.
          // The sentinel can conflict only beyond 255 nesting levels, past the intended limit.
          // Unbalanced braces can change the root, so it is stored here.
          let braceContext: number;
          const stack = this.braceContextStack;
          if (stack.length > MATH_BRACE_CONTEXT_MAX_NESTING) {
            braceContext = this.braceContextNext & 0xff;
          } else if (stack.length > 0) {
            braceContext = stack[stack.length - 1] as number;
          } else {
            stack.push(0xff);
            braceContext = 0xff;
          }

          appendText(tree, beginText, ix, backslashEscaped);
          tree.appendItem(ix, ix + 1, maybeMath(canOpen, canClose, braceContext));
          beginText = ix + 1;
          break;
        }
        case 0x7b: {
          // {
          const stack = this.braceContextStack;
          if (stack.length === MATH_BRACE_CONTEXT_MAX_NESTING) {
            stack.push(this.braceContextNext & 0xff);
            this.braceContextNext = MATH_BRACE_CONTEXT_MAX_NESTING;
          } else if (stack.length > MATH_BRACE_CONTEXT_MAX_NESTING) {
            // When we reach the limit of nesting, switch from actually matching
            // braces to just counting them.
            this.braceContextNext += 1;
          } else if (stack.length > 0) {
            // Store nothing if no math environment has been reached yet.
            stack.push(this.braceContextNext & 0xff);
            this.braceContextNext += 1;
          }
          break;
        }
        case 0x7d: {
          // }
          const stack = this.braceContextStack;
          if (stack.length === 1) {
            // Unbalanced Braces
            //
            // The initial, root top-level brace context is -1, but this is changed whenever an unbalanced
            // close brace is encountered:
            //
            //     This is not a math environment: $}$
            //     ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^|^
            //     -1                               |-2
            //
            // To ensure this can't get parsed as math, each side of the unbalanced
            // brace is an irreversibly separate brace context. As long as the math
            // environment itself contains balanced braces, they should share a top level context.
            //
            //     Math environment contains 2+2: $}$2+2$
            //                                       ^^^ this is a math environment
            stack[0] = ((stack[0] as number) - 1) & 0xff;
          } else if (stack.length > MATH_BRACE_CONTEXT_MAX_NESTING) {
            // When we exceed 25 levels of nesting, switch from accurately balancing braces
            // to just counting them. When we dip back below the limit, switch back.
            if (this.braceContextNext <= MATH_BRACE_CONTEXT_MAX_NESTING) {
              stack.pop();
            } else {
              this.braceContextNext -= 1;
            }
          } else {
            stack.pop();
          }
          break;
        }
        case 0x60: {
          // `
          appendText(tree, beginText, ix, backslashEscaped);
          backslashEscaped = false;
          const count = 1 + scanChRepeat(bytes.subarray(ix + 1), 0x60);
          tree.append({
            start: ix,
            end: ix + count,
            body: maybeCode(count, false),
          });
          beginText = ix + count;
          skip = count - 1;
          break;
        }
        case 0x3c: {
          // <
          if (bytes[ix + 1] !== 0x5c) {
            // Note: could detect some non-HTML cases and early escape here, but not
            // clear that's a win.
            appendText(tree, beginText, ix, backslashEscaped);
            backslashEscaped = false;
            tree.appendItem(ix, ix + 1, IB.MaybeHtml);
            beginText = ix + 1;
          }
          break;
        }
        case 0x21: {
          // !
          if (ix + 1 < bytesLen && bytes[ix + 1] === 0x5b /* [ */) {
            appendText(tree, beginText, ix, backslashEscaped);
            backslashEscaped = false;
            tree.appendItem(ix, ix + 2, IB.MaybeImage);
            beginText = ix + 2;
            skip = 1;
          }
          break;
        }
        case 0x5b: {
          // [
          appendText(tree, beginText, ix, backslashEscaped);
          backslashEscaped = false;
          tree.appendItem(ix, ix + 1, IB.MaybeLinkOpen);
          beginText = ix + 1;
          break;
        }
        case 0x5d: {
          // ]
          appendText(tree, beginText, ix, backslashEscaped);
          backslashEscaped = false;
          tree.appendItem(ix, ix + 1, MAYBE_LINK_CLOSE_TRUE);
          beginText = ix + 1;
          break;
        }
        case 0x26: {
          // &
          const [n, value] = scanEntity(bytes.subarray(ix));
          if (value !== undefined) {
            appendText(tree, beginText, ix, backslashEscaped);
            backslashEscaped = false;
            tree.append({
              start: ix,
              end: ix + n,
              body: { t: "SynthesizeText", cow: this.allocs.allocateCow(value) },
            });
            beginText = ix + n;
            skip = n - 1;
          }
          break;
        }
        case 0x7c: {
          // |
          if (ix !== 0 && bytes[ix - 1] === 0x5c) {
            // escaped pipe
          } else if (mode === TableParseMode.Active) {
            finalIx = ix;
            brk = undefined;
            break scan;
          } else {
            lastPipeIx = ix;
            pipes += 1;
          }
          break;
        }
        case 0x2e: {
          // .
          if (ix + 2 < bytesLen && bytes[ix + 1] === 0x2e && bytes[ix + 2] === 0x2e) {
            appendText(tree, beginText, ix, backslashEscaped);
            backslashEscaped = false;
            tree.appendItem(ix, ix + 3, ELLIPSIS);
            beginText = ix + 3;
            skip = 2;
          }
          break;
        }
        case 0x2d: {
          // -
          const count = 1 + scanChRepeat(bytes.subarray(ix + 1), 0x2d);
          if (count !== 1) {
            let itembody: ItemBody;
            if (count === 2) {
              itembody = { t: "SynthesizeChar", ch: "\u2013" };
            } else if (count === 3) {
              itembody = { t: "SynthesizeChar", ch: "\u2014" };
            } else {
              let ems: number;
              let ens: number;
              switch (count % 6) {
                case 0:
                case 3:
                  ems = Math.floor(count / 3);
                  ens = 0;
                  break;
                case 2:
                case 4:
                  ems = 0;
                  ens = Math.floor(count / 2);
                  break;
                case 1:
                  ems = Math.floor(count / 3) - 1;
                  ens = 2;
                  break;
                default:
                  ems = Math.floor(count / 3);
                  ens = 1;
              }
              // En dash and em dash are each 3 bytes in UTF-8.
              const buf = "\u2014".repeat(ems) + "\u2013".repeat(ens);
              itembody = { t: "SynthesizeText", cow: this.allocs.allocateCow(buf) };
            }

            appendText(tree, beginText, ix, backslashEscaped);
            backslashEscaped = false;
            tree.append({ start: ix, end: ix + count, body: itembody });
            beginText = ix + count;
            skip = count - 1;
          }
          break;
        }
        case 0x27: // '
        case 0x22: {
          // "
          const c = byte;
          const canOpen = delimRunCanOpen(text, start, ix, 1, mode);
          const canClose = delimRunCanClose(text, start, ix, 1, mode);

          appendText(tree, beginText, ix, backslashEscaped);
          backslashEscaped = false;
          tree.append({
            start: ix,
            end: ix + 1,
            body: { t: "MaybeSmartQuote", quote: c, canOpen, canClose },
          });
          beginText = ix + 1;
          break;
        }
        default:
          break;
      }
      ix += skip + 1;
    }
    if (finalIx < 0) finalIx = ix;

    if (brk === undefined) {
      let trailingWhitespace = 0;
      while (
        finalIx - trailingWhitespace > beginText &&
        isAsciiWhitespaceNoNl(bytes[finalIx - 1 - trailingWhitespace] as number)
      ) {
        trailingWhitespace++;
      }
      // need to close text at eof
      appendText(tree, beginText, finalIx - trailingWhitespace, backslashEscaped);
    }
    return [finalIx, brk];
  }

  /**
   * Parses an HTML block of type 1 to 5 beginning at `startIx` and adds its lines to the tree.
   * The block ends on a line containing `htmlEndTag`.
   */
  parseHtmlBlockType1To5(startIx: number, htmlEndTag: string, remainingSpace_: number, indent_: number): number {
    let remainingSpace = remainingSpace_;
    let indent = indent_;
    this.tree.appendItem(startIx, 0, IB.HtmlBlock);
    this.tree.push();

    const bytes = this.text;
    const endTag = encodedEndTag(htmlEndTag);
    let ix = startIx;
    let endIx: number;
    for (;;) {
      const lineStartIx = ix;
      ix += scanNextlineAt(bytes, ix);
      this.appendHtmlLine(Math.max(remainingSpace, indent), lineStartIx, ix);

      const lineStart = new LineStart(bytes, ix);
      const nContainers = scanContainers(this.tree, lineStart, this.options, false);
      if (nContainers < this.tree.spineLen()) {
        endIx = ix;
        break;
      }

      if (bytesContain(bytes, lineStartIx, ix, endTag)) {
        endIx = ix;
        break;
      }

      const nextLineIx = ix + lineStart.bytesScanned();
      if (nextLineIx === bytes.length) {
        endIx = nextLineIx;
        break;
      }
      ix = nextLineIx;
      remainingSpace = lineStart.remainingSpace();
      indent = 0;
    }
    this.pop(endIx);
    return ix;
  }

  /**
   * Parses an HTML block of type 6 or 7 from `startIx` through the line before the next blank line.
   * Adds its HTML lines to the tree.
   */
  parseHtmlBlockType6Or7(startIx: number, remainingSpace_: number, indent_: number): number {
    let remainingSpace = remainingSpace_;
    let indent = indent_;
    this.tree.appendItem(startIx, 0, IB.HtmlBlock);
    this.tree.push();

    const bytes = this.text;
    let ix = startIx;
    let endIx: number;
    for (;;) {
      const lineStartIx = ix;
      ix += scanNextlineAt(bytes, ix);
      this.appendHtmlLine(Math.max(remainingSpace, indent), lineStartIx, ix);

      const lineStart = new LineStart(bytes, ix);
      const nContainers = scanContainers(this.tree, lineStart, this.options, false);
      if (nContainers < this.tree.spineLen() || lineStart.isAtEol()) {
        endIx = ix;
        break;
      }

      const nextLineIx = ix + lineStart.bytesScanned();
      if (nextLineIx === bytes.length || scanBlankLineAt(bytes, nextLineIx) !== undefined) {
        endIx = nextLineIx;
        break;
      }
      ix = nextLineIx;
      remainingSpace = lineStart.remainingSpace();
      indent = 0;
    }
    this.pop(endIx);
    return ix;
  }

  parseIndentedCodeBlock(startIx: number, remainingSpace_: number): number {
    let remainingSpace = remainingSpace_;
    this.tree.appendItem(startIx, 0, IB.IndentCodeBlock);
    this.tree.push();
    const bytes = this.text;
    let lastNonblankChild: TreeIndex | undefined;
    let lastNonblankIx = 0;
    let endIx = 0;
    this.lastLineBlank = false;

    let ix = startIx;
    for (;;) {
      const lineStartIx = ix;
      ix += scanNextlineAt(bytes, ix);
      this.appendCodeText(remainingSpace, lineStartIx, ix);
      // Open spec question: should a newline be synthesized at EOF?

      if (!this.lastLineBlank) {
        lastNonblankChild = this.tree.cur();
        lastNonblankIx = ix;
        endIx = ix;
      }

      const lineStart = new LineStart(bytes, ix);
      const nContainers = scanContainers(this.tree, lineStart, this.options, false);
      if (nContainers < this.tree.spineLen() || !(lineStart.scanSpace(4) || lineStart.isAtEol())) {
        break;
      }
      const nextLineIx = ix + lineStart.bytesScanned();
      if (nextLineIx === bytes.length) {
        break;
      }
      ix = nextLineIx;
      remainingSpace = lineStart.remainingSpace();
      this.lastLineBlank = scanBlankLineAt(bytes, ix) !== undefined;
    }

    // Trim trailing blank lines.
    if (lastNonblankChild !== undefined) {
      this.tree.setNext(lastNonblankChild, undefined);
      this.tree.setEnd(lastNonblankChild, lastNonblankIx);
    }
    this.pop(endIx);
    return ix;
  }

  parseFencedCodeBlock(startIx: number, indent: number, fenceCh: number, nFenceChar: number): number {
    const bytes = this.text;
    let infoStart = startIx + nFenceChar;
    infoStart += scanWhitespaceNoNl(bytes.subarray(infoStart));
    // Note: info strings are typically very short; a forward scan here
    // might be faster.
    let ix = infoStart + scanNextlineAt(bytes, infoStart);
    const infoEnd = ix - scanRevWhile(bytes.subarray(infoStart, ix), isAsciiWhitespace);
    const infoString = unescape(decode(bytes, infoStart, infoEnd), isInTable(this.tree));
    this.tree.appendItem(startIx, 0, { t: "FencedCodeBlock", cow: this.allocs.allocateCow(infoString) });
    this.tree.push();
    for (;;) {
      const lineStart = new LineStart(bytes, ix);
      const nContainers = scanContainers(this.tree, lineStart, this.options, false);
      if (nContainers < this.tree.spineLen()) {
        // Leave container-breaking lines to the main parser; blank lines need separate handling.
        this.pop(ix);
        return ix;
      }
      lineStart.scanSpace(indent);
      const closeLineStart = lineStart.clone();
      if (!closeLineStart.scanSpace(4 - indent)) {
        const closeIx = ix + closeLineStart.bytesScanned();
        const n = scanClosingCodeFence(bytes.subarray(closeIx), fenceCh, nFenceChar);
        if (n !== undefined) {
          ix = closeIx + n;
          this.pop(ix);
          // try to read trailing whitespace or it will register as a completely blank line
          return ix + (scanBlankLineAt(bytes, ix) ?? 0);
        }
      }
      const remainingSpace = lineStart.remainingSpace();
      ix += lineStart.bytesScanned();
      const nextIx = ix + scanNextlineAt(bytes, ix);
      this.appendCodeText(remainingSpace, ix, nextIx);
      ix = nextIx;
    }
  }

  parseMetadataBlock(startIx: number, metadataBlockCh: number): number {
    const bytes = this.text;
    let metadataBlockKind: MetadataBlockKind;
    if (metadataBlockCh === 0x2d /* - */) {
      metadataBlockKind = "YamlStyle";
    } else if (metadataBlockCh === 0x2b /* + */) {
      metadataBlockKind = "PlusesStyle";
    } else {
      throw new Error("Erroneous metadata block character when parsing metadata block");
    }
    // 3 delimiter characters
    let ix = startIx + 3 + scanNextlineAt(bytes, startIx + 3);
    this.tree.appendItem(startIx, 0, { t: "MetadataBlock", kind: metadataBlockKind });
    this.tree.push();
    for (;;) {
      const lineStart = new LineStart(bytes, ix);
      const nContainers = scanContainers(this.tree, lineStart, this.options, false);
      if (nContainers < this.tree.spineLen()) {
        break;
      }
      if (calcIndent(bytes.subarray(ix), 4)[1] === 0) {
        const n = scanClosingMetadataBlock(bytes.subarray(ix), metadataBlockCh);
        if (n !== undefined) {
          ix += n;
          break;
        }
      }
      const remainingSpace = lineStart.remainingSpace();
      ix += lineStart.bytesScanned();
      const nextIx = ix + scanNextlineAt(bytes, ix);
      this.appendCodeText(remainingSpace, ix, nextIx);
      ix = nextIx;
    }

    this.pop(ix);

    // try to read trailing whitespace or it will register as a completely blank line
    return ix + (scanBlankLineAt(bytes, ix) ?? 0);
  }

  appendCodeText(remainingSpace: number, start: number, end: number): void {
    if (remainingSpace > 0) {
      const cowIx = this.allocs.allocateCow(spaces(remainingSpace));
      this.tree.append({
        start,
        end: start,
        body: { t: "SynthesizeText", cow: cowIx },
      });
    }
    if (this.text[end - 2] === 0x0d /* \r */) {
      // Normalize CRLF to LF
      appendText(this.tree, start, end - 2, false);
      appendText(this.tree, end - 1, end, false);
    } else {
      appendText(this.tree, start, end, false);
    }
  }

  /** Appends a line of HTML to the tree. */
  appendHtmlLine(remainingSpace: number, start: number, end: number): void {
    if (remainingSpace > 0) {
      const cowIx = this.allocs.allocateCow(spaces(remainingSpace));
      this.tree.append({
        start,
        end: start,
        body: { t: "SynthesizeText", cow: cowIx },
      });
    }
    if (this.text[end - 2] === 0x0d /* \r */) {
      // Normalize CRLF to LF
      this.tree.append({ start, end: end - 2, body: IB.Html });
      this.tree.append({ start: end - 1, end, body: IB.Html });
    } else {
      this.tree.append({ start, end, body: IB.Html });
    }
  }

  /** Pop a container, setting its end. */
  pop(ix: number): void {
    const curIx = unwrap(this.tree.pop());
    this.tree.setEnd(curIx, ix);
    if (this.tree.body(curIx).t === "DefinitionList") {
      fixupEndOfDefinitionList(this.tree, curIx);
      this.beginListItem = undefined;
    }
    const body = this.tree.body(curIx);
    if ((body.t === "List" || body.t === "DefinitionList") && (body.flags & ListFlags.IS_TIGHT) !== 0) {
      surgerizeTightList(this.tree, curIx);
      this.beginListItem = undefined;
    }
  }

  /**
   * Close a list if it's open. Also set loose if last line was blank
   * and end current list if it's a lone, empty item
   */
  finishList(ix: number): void {
    this.finishEmptyListItem();
    const nodeIx = this.tree.peekUp();
    if (nodeIx !== undefined) {
      const t = this.tree.body(nodeIx).t;
      if (t === "List" || t === "DefinitionList") {
        this.pop(ix);
      }
    }
    if (this.lastLineBlank) {
      const gp = this.tree.peekGrandparent();
      if (gp !== undefined) {
        const body = this.tree.body(gp);
        if (body.t === "List" || body.t === "DefinitionList") {
          body.flags &= ~ListFlags.IS_TIGHT;
        }
      }
      this.lastLineBlank = false;
    }
  }

  finishEmptyListItem(): void {
    const beginListItem = this.beginListItem;
    if (beginListItem !== undefined) {
      if (this.lastLineBlank) {
        // A list item can begin with at most one blank line.
        const nodeIx = this.tree.peekUp();
        if (nodeIx !== undefined) {
          const t = this.tree.body(nodeIx).t;
          if (t === "ListItem" || t === "DefinitionListDefinition") {
            this.pop(beginListItem);
          }
        }
      }
    }
    this.beginListItem = undefined;
  }

  /**
   * Continue an existing list or start a new one if there's not an open
   * list that matches.
   */
  continueList(start: number, ch: number, index: number): void {
    this.finishEmptyListItem();
    const nodeIx = this.tree.peekUp();
    if (nodeIx !== undefined) {
      const body = this.tree.body(nodeIx);
      if (body.t === "List") {
        if (body.listChar === ch) {
          if (this.lastLineBlank) {
            body.flags &= ~ListFlags.IS_TIGHT;
            this.lastLineBlank = false;
          }
          return;
        }
      }
      // Note: this is not the best choice for end; the last list item's end may be better.
      this.finishList(start);
    }
    this.tree.append({
      start,
      end: 0, // will get set later
      body: { t: "List", flags: ListFlags.IS_TIGHT, listChar: ch, start: index },
    });
    this.tree.push();
    this.lastLineBlank = false;
  }

  /**
   * Parse a thematic break.
   *
   * Returns index of start of next line.
   */
  parseHrule(hruleSize: number, ix: number): number {
    this.tree.appendItem(ix, ix + hruleSize, IB.Rule);
    return ix + hruleSize;
  }

  /**
   * Parse an ATX heading.
   *
   * Returns index of start of next line.
   */
  parseAtxHeading(start: number, atxLevel: HeadingLevel): number {
    let ix = start;
    const headingIx = this.tree.append({
      start,
      end: 0, // set later
      body: IB.Root, // set later
    });
    ix += atxLevel;
    // next char is space or eol (guaranteed by scan_atx_heading)
    const bytes = this.text;
    const eolBytes = scanEolAt(bytes, ix);
    if (eolBytes !== undefined) {
      this.tree.setEnd(headingIx, ix + eolBytes);
      this.tree.setBody(headingIx, { t: "Heading", level: atxLevel, heading: undefined });
      return ix + eolBytes;
    }
    // skip leading spaces
    const skipSpaces = scanWhitespaceNoNl(bytes.subarray(ix));
    ix += skipSpaces;

    // now handle the header text
    const headerStart = ix;
    const headerNodeIdx = this.tree.push(); // so that we can set the endpoint later

    // trim the trailing attribute block before parsing the entire line, if necessary
    let end: number;
    let contentEnd: number;
    let attrs: HeadingAttributes | undefined;
    if (has(this.options, Options.ENABLE_HEADING_ATTRIBUTES)) {
      // Headings cannot contain line breaks, so the next line starts after the header.
      const headerEnd = headerStart + scanNextlineAt(bytes, headerStart);
      const [contentEnd_, attrs_] = this.extractAndParseHeadingAttributeBlock(headerStart, headerEnd);
      this.parseLine(ix, contentEnd_, TableParseMode.Disabled);
      end = headerEnd;
      contentEnd = contentEnd_;
      attrs = attrs_;
    } else {
      const [lineIx, lineBrk] = this.parseLine(ix, undefined, TableParseMode.Disabled);
      ix = lineIx;
      // Backslash at end is actually hard line break
      if (lineBrk !== undefined && lineBrk.body.t === "HardBreak" && lineBrk.body.backslash) {
        appendText(this.tree, lineBrk.start, lineBrk.end, false);
      }
      end = ix;
      contentEnd = ix;
      attrs = undefined;
    }
    this.tree.setEnd(headerNodeIdx, end);

    // remove trailing matter from header text
    let emptyTextNode = false;
    const curIx = this.tree.cur();
    if (curIx !== undefined) {
      // remove closing of the ATX heading
      const headerLen = contentEnd - headerStart;
      let limit = 0;
      for (let k = headerLen - 1; k >= 0; k--) {
        const b = bytes[headerStart + k];
        if (!(b === 0x0a || b === 0x0d || b === 0x20)) {
          limit = k + 1;
          break;
        }
      }
      let closer = 0;
      for (let k = limit - 1; k >= 0; k--) {
        if (bytes[headerStart + k] !== 0x23 /* # */) {
          closer = k + 1;
          break;
        }
      }
      if (closer === 0) {
        limit = closer;
      } else {
        let sp = 0;
        while (sp < closer && bytes[headerStart + closer - 1 - sp] === 0x20) sp++;
        if (sp > 0) {
          limit = closer - sp;
        }
      }
      // if text is only spaces, then remove them
      this.tree.setEnd(curIx, limit + headerStart);

      // limit = 0 when text is empty after removing spaces
      if (limit === 0) {
        emptyTextNode = true;
      }
    }

    if (emptyTextNode) {
      this.tree.removeNode();
    } else {
      this.tree.pop();
    }
    this.tree.setBody(headingIx, {
      t: "Heading",
      level: atxLevel,
      heading: attrs !== undefined ? this.allocs.allocateHeading(attrs) : undefined,
    });

    return end;
  }

  /** Returns the number of bytes scanned on success. */
  parseFootnote(start: number): number | undefined {
    const text = this.text;
    if (!(text[start] === 0x5b && text[start + 1] === 0x5e) /* [^ */) {
      return undefined;
    }
    const gfm = hasGfmFootnotes(this.options);
    const scanned = gfm
      ? // GitHub doesn't allow footnote definition labels to contain line breaks.
        // It actually does allow this for link definitions under certain circumstances,
        // but for this it's simpler to avoid it.
        scanLinkLabelRest(text, NO_BREAKS, isInTable(this.tree), start + 2)
      : this.parseRefdefLabel(start + 2);
    if (scanned === undefined) return undefined;
    let i = scanned[0];
    const label = scanned[1];
    if (gfm && (label.includes("\r") || label.includes("\n"))) {
      // GitHub doesn't allow footnote definition labels to contain line breaks,
      // even if they're escaped.
      return undefined;
    }
    i += 2;
    if (text[start + i] !== 0x3a /* : */) {
      return undefined;
    }
    i += 1;
    this.finishList(start);
    const nodeIx = this.tree.peekUp();
    if (nodeIx !== undefined) {
      if (this.tree.body(nodeIx).t === "FootnoteDefinition") {
        // finish previous footnote if it's still open
        this.pop(start);
      }
    }
    if (gfm) {
      i += scanWhitespaceNoNl(text.subarray(start + i));
    }
    this.allocs.footdefs.insert(label, new FootnoteDef(0));
    this.tree.append({
      start,
      end: 0, // will get set later
      // Note: the label here may not be strictly necessary.
      body: { t: "FootnoteDefinition", cow: this.allocs.allocateCow(label) },
    });
    this.tree.push();
    return i;
  }

  /**
   * Tries to parse a reference label, which can be interrupted by new blocks.
   * On success, returns the number of bytes of the label and the label itself.
   */
  parseRefdefLabel(start: number): [number, string] | undefined {
    return scanLinkLabelRest(
      this.text,
      (bytes: Uint8Array): number | undefined => {
        const lineStart = new LineStart(bytes);
        const treePosition = scanContainers(this.tree, lineStart, this.options, false);
        const currentContainer = treePosition === this.tree.spineLen();
        if (lineStart.scanSpace(4)) {
          return lineStart.bytesScanned();
        }
        const bytesScanned = lineStart.bytesScanned();
        const suffix = bytes.subarray(bytesScanned);
        if (
          this.scanParagraphInterrupt(suffix, currentContainer, treePosition) ||
          (currentContainer && scanSetextHeading(suffix) !== undefined)
        ) {
          return undefined;
        } else {
          return bytesScanned;
        }
      },
      isInTable(this.tree),
      start,
    );
  }

  /** Returns number of bytes scanned, label and definition on success. */
  parseRefdefTotal(start: number): [number, string, LinkDef] | undefined {
    if (this.text[start] !== 0x5b /* [ */) {
      return undefined;
    }
    const labelScan = this.parseRefdefLabel(start + 1);
    if (labelScan === undefined) return undefined;
    let i = labelScan[0];
    const label = labelScan[1];
    i += 1;
    if (this.text[start + i] !== 0x3a /* : */) {
      return undefined;
    }
    i += 1;
    const refdef = this.scanRefdef(start, start + i);
    if (refdef === undefined) return undefined;
    const [bytecount, linkDef] = refdef;
    return [bytecount + i, label, linkDef];
  }

  /** Returns number of bytes and number of newlines */
  scanRefdefSpace(bytes: Uint8Array, i_: number): [number, number] | undefined {
    let i = i_;
    let newlines = 0;
    for (;;) {
      const whitespaces = scanWhitespaceNoNl(bytes.subarray(i));
      i += whitespaces;
      const eolBytes = scanEolAt(bytes, i);
      if (eolBytes !== undefined) {
        i += eolBytes;
        newlines += 1;
        if (newlines > 1) {
          return undefined;
        }
      } else {
        break;
      }
      const lineStart = new LineStart(bytes, i);
      const treePosition = scanContainers(this.tree, lineStart, this.options, false);
      const currentContainer = treePosition === this.tree.spineLen();
      if (!lineStart.scanSpace(4)) {
        const suffix = bytes.subarray(i + lineStart.bytesScanned());
        if (
          this.scanParagraphInterrupt(suffix, currentContainer, treePosition) ||
          scanSetextHeading(suffix) !== undefined
        ) {
          return undefined;
        }
      }
      i += lineStart.bytesScanned();
    }
    return [i, newlines];
  }

  /**
   * Returns the title length in bytes and the title string. `base` is the title slice's byte offset in `this.text`.
   */
  scanRefdefTitle(base: number): [number, string] | undefined {
    const text = this.text;
    const len = text.length - base;
    if (len <= 0) return undefined;
    let closingDelim: number;
    switch (text[base]) {
      case 0x27:
        closingDelim = 0x27;
        break;
      case 0x22:
        closingDelim = 0x22;
        break;
      case 0x28:
        closingDelim = 0x29;
        break;
      default:
        return undefined;
    }
    let bytecount = 1;
    let linestart = 1;

    let linebuf: string[] | undefined;

    while (bytecount < len) {
      const c = text[base + bytecount] as number;
      if (c === 0x28 /* ( */ && closingDelim === 0x29) {
        // https://spec.commonmark.org/0.30/#link-title
        // a sequence of zero or more characters between matching parentheses ((...)),
        // including a ( or ) character only if it is backslash-escaped.
        return undefined;
      } else if (c === 0x0a || c === 0x0d) {
        // push text to line buffer
        // this is used to strip the block formatting:
        //
        // > [first]: http://example.com "
        // > second"
        //
        // should get turned into `<a href="example.com" title=" second">first</a>`
        if (linebuf === undefined) linebuf = [];
        linebuf.push(decode(text, base + linestart, base + bytecount));
        linebuf.push("\n"); // normalize line breaks
        // skip line break
        bytecount += 1;
        if (c === 0x0d && bytecount < len && text[base + bytecount] === 0x0a) {
          bytecount += 1;
        }
        const lineStart = new LineStart(text, base + bytecount);
        const treePosition = scanContainers(this.tree, lineStart, this.options, false);
        const currentContainer = treePosition === this.tree.spineLen();
        if (!lineStart.scanSpace(4)) {
          const suffix = text.subarray(base + bytecount + lineStart.bytesScanned());
          if (
            this.scanParagraphInterrupt(suffix, currentContainer, treePosition) ||
            scanSetextHeading(suffix) !== undefined
          ) {
            return undefined;
          }
        }
        lineStart.scanAllSpace();
        bytecount += lineStart.bytesScanned();
        linestart = bytecount;
        if (scanBlankLineAt(text, base + bytecount) !== undefined) {
          // blank line - not allowed
          return undefined;
        }
      } else if (c === 0x5c /* \ */) {
        bytecount += 1;
        if (bytecount < len) {
          const c2 = text[base + bytecount];
          if (c2 !== 0x0d && c2 !== 0x0a) {
            bytecount += 1;
          }
        }
      } else if (c === closingDelim) {
        let cow: string;
        if (linebuf !== undefined) {
          linebuf.push(decode(text, base + linestart, base + bytecount));
          cow = linebuf.join("");
        } else {
          cow = decode(text, base + linestart, base + bytecount);
        }
        return [bytecount + 1, cow];
      } else {
        bytecount += 1;
      }
    }
    return undefined;
  }

  /**
   * Returns # of bytes and definition.
   * Assumes the label of the reference including colon has already been scanned.
   */
  scanRefdef(spanStart: number, start: number): [number, LinkDef] | undefined {
    const bytes = this.text;

    // whitespace between label and url (including up to one newline)
    const space = this.scanRefdefSpace(bytes, start);
    if (space === undefined) return undefined;
    let i = space[0];

    // scan link dest
    const destScan = scanLinkDest(bytes, i, LINK_MAX_NESTED_PARENS);
    if (destScan === undefined) return undefined;
    const [destLength, destRaw] = destScan;
    if (destLength === 0) {
      return undefined;
    }
    const dest = unescape(destRaw, isInTable(this.tree));
    i += destLength;

    // no title
    const backup: [number, LinkDef] = [i - start, new LinkDef(dest, undefined, { start: spanStart, end: i })];

    // scan whitespace between dest and label
    let newlines: number;
    const space2 = this.scanRefdefSpace(bytes, i);
    if (space2 !== undefined) {
      const newI = space2[0];
      let nl = space2[1];
      if (i === bytes.length) {
        nl += 1;
      }
      if (newI === i && nl === 0) {
        return undefined;
      }
      if (nl > 1) {
        return backup;
      }
      i = newI;
      newlines = nl;
    } else {
      return backup;
    }

    // scan title
    // if this fails but newline == 1, return also a refdef without title
    const titleScan = this.scanRefdefTitle(i);
    if (titleScan !== undefined) {
      const [titleLength, title] = titleScan;
      i += titleLength;
      if (scanBlankLineAt(bytes, i) !== undefined) {
        backup[0] = i - start;
        backup[1].span = { start: spanStart, end: i };
        backup[1].title = unescape(title, isInTable(this.tree));
        return backup;
      }
    }
    if (newlines > 0) {
      return backup;
    } else {
      return undefined;
    }
  }

  /** Checks whether we should break a paragraph on the given input. */
  scanParagraphInterrupt(bytes: Uint8Array, currentContainer: boolean, treePosition: number): boolean {
    if (
      scanParagraphInterruptNoTable(
        bytes,
        currentContainer,
        has(this.options, Options.ENABLE_FOOTNOTES),
        has(this.options, Options.ENABLE_DEFINITION_LIST),
        this.tree,
        treePosition,
      )
    ) {
      return true;
    }
    // pulldown-cmark allows heavy tables, that have a `|` on the header row,
    // to interrupt paragraphs.
    //
    // ```markdown
    // This is a table
    // | a | b | c |
    // |---|---|---|
    // | d | e | f |
    //
    // This is not a table
    //  a | b | c
    // ---|---|---
    //  d | e | f
    // ```
    if (!has(this.options, Options.ENABLE_TABLES) || bytes[0] !== 0x7c /* | */) {
      return false;
    }

    // Checking if something's a valid table or not requires looking at two lines.
    // First line, count unescaped pipes.
    let pipes = 0;
    let nextLineIx = 0;
    let bsesc = false;
    let lastPipeIx = 0;
    for (let i = 0; i < bytes.length; i++) {
      const byte = bytes[i] as number;
      if (byte === 0x5c) {
        bsesc = true;
        continue;
      } else if (byte === 0x7c && !bsesc) {
        pipes += 1;
        lastPipeIx = i;
      } else if (byte === 0x0d || byte === 0x0a) {
        nextLineIx = i + unwrap(scanEolAt(bytes, i));
        break;
      }
      bsesc = false;
    }

    // scan_eol can't return 0, so this can't be zero
    if (nextLineIx === 0) {
      return false;
    }

    // Scan the table head: the delimiter row of pipes and dashes below the header row.
    // It may be nested in a block quote, which prefixes every row, including the delimiter row, with `>`.
    // Skip those prefixes before checking the table head.
    const lineStart = new LineStart(bytes, nextLineIx);
    if (scanContainers(this.tree, lineStart, this.options, false) !== this.tree.spineLen()) {
      return false;
    }
    const tableHeadIx = nextLineIx + lineStart.bytesScanned();
    const [tableHeadBytes, alignment] = scanTableHead(bytes.subarray(tableHeadIx));

    if (tableHeadBytes === 0) {
      return false;
    }

    // computing header count from number of pipes
    const headerCount = countHeaderCols(bytes, pipes, 0, lastPipeIx);

    // make sure they match the number of columns we find in separator line
    return alignment.length === headerCount;
  }

  /**
   * Extracts and parses a heading attribute block if exists.
   *
   * Returns `(end_offset_of_heading_content, (id, classes))`.
   *
   * If `header_end` is less than or equal to `header_start`, the given
   * input is considered as empty.
   */
  extractAndParseHeadingAttributeBlock(
    headerStart: number,
    headerEnd: number,
  ): [number, HeadingAttributes | undefined] {
    if (!has(this.options, Options.ENABLE_HEADING_ATTRIBUTES)) {
      return [headerEnd, undefined];
    }

    // extract the trailing attribute block
    const headerBytes = this.text.subarray(headerStart, Math.max(headerStart, headerEnd));
    const [contentLen, attrBlockRangeRel] = extractAttributeBlockContentFromHeaderText(headerBytes);
    const contentEnd = headerStart + contentLen;
    const attrs =
      attrBlockRangeRel !== undefined
        ? parseInsideAttributeBlock(
            decode(this.text, headerStart + attrBlockRangeRel.start, headerStart + attrBlockRangeRel.end),
          )
        : undefined;
    return [contentEnd, attrs];
  }
}

/** A link label line break handler that refuses every break. */
const NO_BREAKS = (): number | undefined => undefined;

const HARD_BREAK_BACKSLASH: ItemBody = shared({ t: "HardBreak", backslash: true });
const HARD_BREAK_SPACES: ItemBody = shared({ t: "HardBreak", backslash: false });
const MAYBE_LINK_CLOSE_TRUE: ItemBody = shared({ t: "MaybeLinkClose", couldBeRef: true });
const ELLIPSIS: ItemBody = shared({ t: "SynthesizeChar", ch: "\u2026" });

/** `"   "[..n]`. */
function spaces(n: number): string {
  if (n > 3) throw new Error(`byte index ${n} is out of bounds of \`   \``);
  return "   ".slice(0, n);
}

/**
 * Computes the number of header columns in a table line by computing the number of dividing pipes
 * that aren't followed or preceded by whitespace.
 */
function countHeaderCols(bytes: Uint8Array, pipes_: number, start_: number, lastPipeIx: number): number {
  let pipes = pipes_;
  let start = start_;
  // was first pipe preceded by whitespace? if so, subtract one
  start += scanWhitespaceNoNl(bytes.subarray(start));
  if (bytes[start] === 0x7c /* | */) {
    pipes -= 1;
  }

  // was last pipe followed by whitespace? if so, sub one
  if (scanBlankLineAt(bytes, lastPipeIx + 1) !== undefined) {
    return pipes;
  } else {
    return pipes + 1;
  }
}

/**
 * Checks whether we should break a paragraph on the given input.
 *
 * Use `FirstPass::scan_paragraph_interrupt` in any context that allows
 * tables to interrupt the paragraph.
 */
function scanParagraphInterruptNoTable(
  bytes: Uint8Array,
  currentContainer: boolean,
  hasFootnote: boolean,
  definitionList: boolean,
  tree: Tree,
  treePosition: number,
): boolean {
  if (
    scanEol(bytes) !== undefined ||
    scanHrule(bytes).ok ||
    scanAtxHeading(bytes) !== undefined ||
    scanCodeFence(bytes) !== undefined ||
    scanBlockquoteStart(bytes) !== undefined
  ) {
    return true;
  }
  const li = scanListitem(bytes);
  if (li !== undefined) {
    const [ix, delim, index] = li;
    if (
      !currentContainer ||
      isInTable(tree) ||
      // Empty lists and numbered lists that start above 1 cannot interrupt a paragraph.
      ((delim === 0x2a || delim === 0x2d || delim === 0x2b || index === 1) &&
        scanBlankLineAt(bytes, ix) === undefined)
    ) {
      return true;
    }
  }
  if (
    bytes[0] === 0x3c /* < */ &&
    (getHtmlEndTag(bytes.subarray(1)) !== undefined || startsHtmlBlockType6(bytes.subarray(1)))
  ) {
    return true;
  }
  if (definitionList && bytes[0] === 0x3a /* : */) {
    let ok = false;
    if (currentContainer) {
      const cur = tree.peekUp();
      if (cur !== undefined) {
        const t = tree.body(cur).t;
        ok = t === "Paragraph" || t === "TightParagraph" || t === "MaybeDefinitionListTitle";
      }
    }
    if (!ok) {
      const spine = tree.walkSpine();
      if (treePosition < spine.length) {
        ok = tree.body(spine[treePosition] as TreeIndex).t === "DefinitionListDefinition";
      }
    }
    if (ok) return true;
  }
  if (hasFootnote && bytes[0] === 0x5b && bytes[1] === 0x5e /* [^ */) {
    const r = scanLinkLabelRest(bytes, NO_BREAKS, isInTable(tree), 2);
    if (r !== undefined && bytes[2 + r[0]] === 0x3a /* : */) return true;
  }
  return false;
}

/** The UTF-8 bytes of each HTML block end tag, encoded once. */
const END_TAGS = new Map<string, Uint8Array>();

function encodedEndTag(tag: string): Uint8Array {
  let b = END_TAGS.get(tag);
  if (b === undefined) {
    b = ENCODER.encode(tag);
    END_TAGS.set(tag, b);
  }
  return b;
}

const BEGIN_TAGS: readonly Uint8Array[] = ["pre", "style", "script", "textarea"].map((s) => ENCODER.encode(s));
const BEGIN_END_TAGS = ["</pre>", "</style>", "</script>", "</textarea>"] as const;
const ST_BEGIN_TAGS: readonly Uint8Array[] = ["!--", "?", "![CDATA["].map((s) => ENCODER.encode(s));
const ST_END_TAGS = ["-->", "?>", "]]>"] as const;

/** ASCII lowercase of a byte. */
function lowerByte(b: number): number {
  return b >= 0x41 && b <= 0x5a ? b + 0x20 : b;
}

function isAsciiAlphabeticByte(b: number): boolean {
  return (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
}

/** Assumes `text_bytes` is preceded by `<`. */
function getHtmlEndTag(textBytes: Uint8Array): string | undefined {
  for (let k = 0; k < BEGIN_TAGS.length; k++) {
    const begTag = BEGIN_TAGS[k] as Uint8Array;
    const endTag = BEGIN_END_TAGS[k] as string;
    const tagLen = begTag.length;

    if (textBytes.length < tagLen) {
      // begin tags are increasing in size
      break;
    }

    let eq = true;
    for (let j = 0; j < tagLen; j++) {
      if (lowerByte(textBytes[j] as number) !== lowerByte(begTag[j] as number)) {
        eq = false;
        break;
      }
    }
    if (!eq) {
      continue;
    }

    // Must either be the end of the line...
    if (textBytes.length === tagLen) {
      return endTag;
    }

    // ...or be followed by whitespace, newline, or '>'.
    const s = textBytes[tagLen] as number;
    if (isAsciiWhitespace(s) || s === 0x3e /* > */) {
      return endTag;
    }
  }

  for (let k = 0; k < ST_BEGIN_TAGS.length; k++) {
    const begTag = ST_BEGIN_TAGS[k] as Uint8Array;
    if (textBytes.length >= begTag.length) {
      let eq = true;
      for (let j = 0; j < begTag.length; j++) {
        if (textBytes[j] !== begTag[j]) {
          eq = false;
          break;
        }
      }
      if (eq) return ST_END_TAGS[k];
    }
  }

  if (textBytes.length > 1 && textBytes[0] === 0x21 /* ! */ && isAsciiAlphabeticByte(textBytes[1] as number)) {
    return ">";
  } else {
    return undefined;
  }
}

function surgerizeTightList(tree: Tree, listIx: TreeIndex): void {
  let listItem = tree.child(listIx);
  while (listItem !== undefined) {
    const listitemIx: TreeIndex = listItem;
    let nodeIx = tree.child(listitemIx);
    while (nodeIx !== undefined) {
      if (tree.body(nodeIx).t === "Paragraph") {
        tree.setBody(nodeIx, IB.TightParagraph);
      }
      nodeIx = tree.next(nodeIx);
    }

    listItem = tree.next(listitemIx);
  }
}

function fixupEndOfDefinitionList(tree: Tree, listIx: TreeIndex): void {
  let listItem = tree.child(listIx);
  let previousListItem: TreeIndex | undefined;
  while (listItem !== undefined) {
    const listitemIx: TreeIndex = listItem;
    const t = tree.body(listitemIx).t;
    if (t === "DefinitionListTitle" || t === "DefinitionListDefinition") {
      previousListItem = listItem;
      listItem = tree.next(listitemIx);
    } else if (t === "MaybeDefinitionListTitle") {
      tree.setBody(listitemIx, IB.Paragraph);
      break;
    } else {
      break;
    }
  }
  if (previousListItem !== undefined) {
    tree.truncateToParent(previousListItem);
  }
}

/**
 * Tests whether a delimiter run is left-flanking under CommonMark and, for underscores, is not intraword.
 * `text` is the full input. `start` and `ix` are absolute byte offsets into it.
 */
function delimRunCanOpen(text: Uint8Array, start: number, ix: number, runLen: number, mode: TableParseMode): boolean {
  const nextChar = cpAt(text, ix + runLen);
  if (nextChar < 0) {
    return false;
  }
  if (cpIsWhitespace(nextChar)) {
    return false;
  }
  if (ix === start) {
    return true;
  }
  if (mode === TableParseMode.Active) {
    if (endsWithUnescapedPipe(text, start, ix)) {
      return true;
    }
    if (nextChar === 0x7c /* | */) {
      return false;
    }
  }
  const delim = text[ix] as number;
  // `*` and `~~` can be intraword, `_` and `~` cannot
  if (delim === 0x2a && !cpIsPunctuation(nextChar)) {
    return true;
  }
  if (delim === 0x7e && runLen > 1) {
    return true;
  }
  const prevChar = cpBefore(text, ix);
  if (delim === 0x7e && prevChar === 0x7e && !cpIsPunctuation(nextChar)) {
    return true;
  }

  return (
    cpIsWhitespace(prevChar) ||
    (cpIsPunctuation(prevChar) && (delim !== 0x27 || !(prevChar === 0x5d /* ] */ || prevChar === 0x29) /* ) */))
  );
}

/**
 * Tests whether a delimiter run is right-flanking under CommonMark and, for underscores, is not intraword.
 */
function delimRunCanClose(text: Uint8Array, start: number, ix: number, runLen: number, mode: TableParseMode): boolean {
  if (ix === start) {
    return false;
  }
  const prevChar = cpBefore(text, ix);
  if (cpIsWhitespace(prevChar)) {
    return false;
  }
  const nextChar = cpAt(text, ix + runLen);
  if (nextChar < 0) {
    return true;
  }
  if (mode === TableParseMode.Active) {
    if (endsWithUnescapedPipe(text, start, ix)) {
      return false;
    }
    if (nextChar === 0x7c /* | */) {
      return true;
    }
  }
  const delim = text[ix] as number;
  // `*` and `~~` can be intraword, `_` and `~` cannot
  if ((delim === 0x2a || (delim === 0x7e && runLen > 1)) && !cpIsPunctuation(prevChar)) {
    return true;
  }
  if (delim === 0x7e && prevChar === 0x7e) {
    return true;
  }

  return cpIsWhitespace(nextChar) || cpIsPunctuation(nextChar);
}

/** `[bool; 256]` as bytes: 1 marks a special byte. */
export type LookupTable = Uint8Array;

/** The scalar lookup table marks the same special bytes used by inline scanning. */
export function createLut(options: number): LookupTable {
  return specialBytes(options);
}

function specialBytes(options: number): LookupTable {
  const bytes = new Uint8Array(256);
  const standardBytes = [0x0a, 0x0d, 0x2a, 0x5f, 0x26, 0x5c, 0x5b, 0x5d, 0x3c, 0x21, 0x60]; // \n \r * _ & \ [ ] < ! `

  for (const byte of standardBytes) {
    bytes[byte] = 1;
  }
  if (has(options, Options.ENABLE_TABLES)) {
    bytes[0x7c] = 1; // |
  }
  if (has(options, Options.ENABLE_STRIKETHROUGH) || has(options, Options.ENABLE_SUBSCRIPT)) {
    bytes[0x7e] = 1; // ~
  }
  if (has(options, Options.ENABLE_SUPERSCRIPT)) {
    bytes[0x5e] = 1; // ^
  }
  if (has(options, Options.ENABLE_MATH)) {
    bytes[0x24] = 1; // $
    bytes[0x7b] = 1; // {
    bytes[0x7d] = 1; // }
  }
  if (has(options, Options.ENABLE_SMART_PUNCTUATION)) {
    for (const byte of [0x2e, 0x2d, 0x22, 0x27]) {
      // . - " '
      bytes[byte] = 1;
    }
  }

  return bytes;
}

export type LoopInstruction<T> =
  /** Continue looking for more special bytes, but skip next few bytes. */
  | { kind: "ContinueAndSkip"; skip: number }
  /** Break looping immediately, returning with the given index and value. */
  | { kind: "BreakAtWith"; ix: number; value: T };

export function iterateSpecialBytes<T>(
  lut: LookupTable,
  bytes: Uint8Array,
  ix_: number,
  callback: (ix: number, byte: number) => LoopInstruction<T | undefined>,
): [number, T | undefined] {
  let ix = ix_;
  while (ix < bytes.length) {
    const b = bytes[ix] as number;
    if (lut[b] === 1) {
      const r = callback(ix, b);
      if (r.kind === "ContinueAndSkip") {
        ix += r.skip;
      } else {
        return [r.ix, r.value];
      }
    }
    ix += 1;
  }

  return [ix, undefined];
}

/**
 * Split the usual heading content range and the content inside the trailing attribute block.
 *
 * Returns `(leading_content_len, Option<trailing_attr_block_range>)`.
 *
 * Note that `trailing_attr_block_range` will be empty range when the block
 * is `{}`, since the range is content inside the wrapping `{` and `}`.
 *
 * The closing `}` of an attribute block can have trailing whitespaces.
 * They are automatically trimmed when the attribute block is being searched.
 *
 * However, this method does not trim the trailing whitespaces of heading content.
 * It is callers' responsibility to trim them if necessary.
 */
function extractAttributeBlockContentFromHeaderText(
  heading: Uint8Array,
): [number, { start: number; end: number } | undefined] {
  const headingLen = heading.length;
  let ix = headingLen;
  while (ix > 0) {
    const b = heading[ix - 1];
    if (b === 0x0a || b === 0x0d || b === 0x20 || b === 0x09) ix--;
    else break;
  }
  if (ix === 0) {
    return [headingLen, undefined];
  }

  const attrBlockClose = ix - 1;
  if (heading[attrBlockClose] !== 0x7d /* } */) {
    // The last character is not `}`. No attribute blocks found.
    return [headingLen, undefined];
  }
  // move cursor before the closing right brace (`}`)
  ix -= 1;

  // Stop at braces, backslashes, angle brackets and newlines.
  // Braces delimit the block. Escape handling varies among Markdown processors; escaped characters form separate text
  // nodes, making trailing-block trimming difficult.
  // HTML inside attribute values is not converted consistently. Stop at tag delimiters to avoid compatibility issues.
  // Setext headings span lines, but parsing stores each line as a separate text node.
  // Newline-bearing attribute blocks are unsupported.
  while (ix > 0) {
    const b = heading[ix - 1];
    if (b === 0x7b || b === 0x7d || b === 0x3c || b === 0x3e || b === 0x5c || b === 0x0a || b === 0x0d) break;
    ix--;
  }
  if (ix === 0) {
    // `{` is not found. No attribute blocks available.
    return [headingLen, undefined];
  }
  const attrBlockOpen = ix - 1;
  if (heading[attrBlockOpen] !== 0x7b /* { */) {
    // `{` is not found. No attribute blocks available.
    return [headingLen, undefined];
  }

  return [attrBlockOpen, { start: ix, end: attrBlockClose }];
}

/** `u8::is_ascii_whitespace` (no vertical tab). */
function isSplitAsciiWhitespace(c: number): boolean {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

/**
 * Parses an attribute block content, such as `.class1 #id .class2`.
 *
 * Returns `(id, classes)`.
 *
 * It is callers' responsibility to find opening and closing characters of the attribute
 * block. Usually [`extract_attribute_block_content_from_header_text`] function does it for you.
 *
 * Attributes require explicit whitespace separators.
 * This keeps conversion simple and avoids less obvious rules that could reduce compatibility.
 * It matches the common design of implementations that support attribute blocks.
 *
 * See also: [`Options::ENABLE_HEADING_ATTRIBUTES`].
 */
function parseInsideAttributeBlock(insideAttrBlock: string): HeadingAttributes | undefined {
  let id: string | undefined;
  const classes: string[] = [];
  const attrs: [string, string | undefined][] = [];

  // `str::split_ascii_whitespace`
  const parts: string[] = [];
  let begin = -1;
  for (let k = 0; k < insideAttrBlock.length; k++) {
    if (isSplitAsciiWhitespace(insideAttrBlock.charCodeAt(k))) {
      if (begin >= 0) {
        parts.push(insideAttrBlock.slice(begin, k));
        begin = -1;
      }
    } else if (begin < 0) {
      begin = k;
    }
  }
  if (begin >= 0) parts.push(insideAttrBlock.slice(begin));

  for (const attr of parts) {
    // iterator returned by `str::split_ascii_whitespace` never emits empty
    // strings, so taking first byte won't panic.
    // `attr.len() > 1` counts UTF-8 bytes: true for one non-ASCII char too.
    if (attr.length > 1 || attr.charCodeAt(0) >= 0x80) {
      const firstByte = attr.charCodeAt(0);
      if (firstByte === 0x23 /* # */) {
        id = attr.slice(1);
      } else if (firstByte === 0x2e /* . */) {
        classes.push(attr.slice(1));
      } else {
        const eq = attr.indexOf("=");
        if (eq >= 0) {
          attrs.push([attr.slice(0, eq), attr.slice(eq + 1)]);
        } else {
          attrs.push([attr, undefined]);
        }
      }
    }
  }

  return new HeadingAttributes(id, classes, attrs);
}
