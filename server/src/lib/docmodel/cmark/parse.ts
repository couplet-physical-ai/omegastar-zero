// Copyright 2017 Google Inc. All rights reserved.
//
// Permission is granted, free of charge, to anyone obtaining a copy of this software and its documentation.
// Recipients may deal in the Software without restriction.
// This includes, without limitation, the rights to use, copy, modify, merge, publish, distribute, sublicense,
// and/or sell copies of the Software.
// Recipients may furnish the Software to others, subject to these conditions:
//
// The copyright notice and this permission notice must appear in all copies or substantial portions.
//
// The Software is provided "AS IS", without warranties of any kind, express or implied.
// This includes warranties of merchantability, fitness for a particular purpose, and noninfringement.
//
// Authors and copyright holders are not liable for any claim, damages, or other liability.
// This applies in contract, tort, or otherwise, when arising from, out of, or in connection with the Software.
// It also applies to the Software's use or other dealings in the Software.

// pulldown-cmark 0.13.6 (MIT).
// The input is a JS string plus its UTF-8 bytes; every offset is a UTF-8 byte offset, exactly as in Rust.
//! Tree-based two pass parser.

import { ok as assert } from "node:assert";
import { utf8Len } from "../rs.ts";
import { runFirstPass } from "./firstpass.ts";
import { IB, type ItemBody, ListFlags, TEXT, TEXT_ESCAPED, isInline, isMaybeInline, shared } from "./item.ts";
import {
  type Alignment,
  type Event,
  type LinkType,
  LinkType as LT,
  Options,
  type Range,
  type Tag,
  type TagEnd,
  has,
  hasGfmFootnotes,
} from "./lib.ts";
import { type LinebreakHandler, type LinkLabel, scanLinkLabelRest } from "./linklabel.ts";
import { isAsciiPunctuation } from "./puncttable.ts";
import {
  LineStart,
  scanAutolink,
  scanEntity,
  scanHtmlBlockInner,
  scanInlineHtmlComment,
  scanInlineHtmlProcessing,
  scanLinkDest,
  scanWikilinkPipe,
  unescape,
} from "./scanners.ts";
import { type CowStr, decodeUtf8, sliceUtf8, utf8Bytes } from "./strings.ts";
import { IntVec, type Tree, type TreeIndex } from "./tree.ts";
import { uniCaseKey } from "./unicase.ts";

// Nested parentheses in link destinations can cause denial of service at arbitrary depth.
// The CommonMark spec permits a depth limit of 3 or greater: https://spec.commonmark.org/0.29/#link-destination
export const LINK_MAX_NESTED_PARENS = 32;

const SYNTH_BANG: ItemBody = shared({ t: "SynthesizeChar", ch: "!" });
const MAYBE_LINK_CLOSE_FALSE: ItemBody = shared({ t: "MaybeLinkClose", couldBeRef: false });
const SYNTH_BACKSLASH: ItemBody = shared({ t: "SynthesizeChar", ch: "\\" });

function unwrap<T>(v: T | undefined): T {
  assert(v !== undefined);
  return v;
}

/** `LinkType::to_unknown`. */
function linkTypeToUnknown(lt: LinkType): LinkType {
  switch (lt.kind) {
    case "Reference":
      return LT.ReferenceUnknown;
    case "Collapsed":
      return LT.CollapsedUnknown;
    case "Shortcut":
      return LT.ShortcutUnknown;
    default:
      throw new Error("internal error: entered unreachable code");
  }
}

export class BrokenLink {
  span: Range;
  linkType: LinkType;
  reference: CowStr;

  constructor(span: Range, linkType: LinkType, reference: CowStr) {
    this.span = span;
    this.linkType = linkType;
    this.reference = reference;
  }

  /**
   * Moves the link into version with a static lifetime.
   *
   * The `reference` member is cloned to a Boxed or Inline version.
   */
  intoStatic(): BrokenLink {
    return new BrokenLink({ start: this.span.start, end: this.span.end }, this.linkType, this.reference);
  }
}

/**
 * Trait for broken link callbacks.
 *
 * See [Parser::new_with_broken_link_callback].
 * A closure: returns the `(url, title)` pair to use, or `undefined` to leave the link broken.
 */
export type BrokenLinkCallback = (link: BrokenLink) => [CowStr, CowStr] | undefined;

/** Broken link callback that does nothing. */
export const DefaultBrokenLinkCallback: BrokenLinkCallback = () => undefined;

/** Markdown event iterator. */
export class Parser implements Iterable<Event> {
  text: string;
  /** The UTF-8 bytes of `text`; every offset indexes this. */
  bytes: Uint8Array;
  options: number;
  tree: Tree;
  allocs: Allocations;
  brokenLinkCallback: BrokenLinkCallback | undefined;
  htmlScanGuard: HtmlScanGuard;

  // https://github.com/pulldown-cmark/pulldown-cmark/issues/844
  // Consider this example:
  //
  //     [x]: xxx...
  //     [x]
  //     [x]
  //     [x]
  //
  // Which expands to this HTML:
  //
  //     <a href="xxx...">x</a>
  //     <a href="xxx...">x</a>
  //     <a href="xxx...">x</a>
  //
  // This is quadratic growth, because it's filling in the area of a square.
  // To prevent this, track how much it's expanded and limit it.
  linkRefExpansionLimit: number;

  // used by inline passes. store them here for reuse
  inlineStack: InlineStack;
  linkStack: LinkStack;
  wikilinkStack: LinkStack;
  codeDelims: CodeDelims;
  mathDelims: MathDelims;

  /** Source range of the event `next()` returned last (read by `OffsetIter`). */
  lastStart = 0;
  lastEnd = 0;

  /** The line break handler of link labels: skips the container prefixes of the next line. */
  private readonly labelBreaks: LinebreakHandler = (b) => skipContainerPrefixes(this.tree, b, this.options);

  /** The result of the last link label scan. */
  private readonly labelScan: LabelScan = { len: 0, footnote: false, label: "" };

  /** The last block found without a possible span (`spansPossible`). */
  private plainBlock: TreeIndex | undefined = undefined;

  /** Reused events (`stream`), when the consumer reads each event before it asks for the next one. */
  private scratch: Scratch | undefined = undefined;

  constructor(text: string, options: number = Options.empty, brokenLinkCallback?: BrokenLinkCallback) {
    const bytes = utf8Bytes(text);
    const [tree, allocs] = runFirstPass(text, options, bytes);
    tree.reset();
    this.text = text;
    this.bytes = bytes;
    this.options = options;
    this.tree = tree;
    this.allocs = allocs;
    this.brokenLinkCallback = brokenLinkCallback;
    this.inlineStack = new InlineStack();
    this.linkStack = new LinkStack();
    this.wikilinkStack = new LinkStack();
    this.htmlScanGuard = new HtmlScanGuard();
    // always allow 100KiB
    this.linkRefExpansionLimit = Math.max(this.bytes.length, 100_000);
    this.codeDelims = new CodeDelims();
    this.mathDelims = new MathDelims();
  }

  /**
   * Each text event type reuses one object.
   * The object remains valid until the next call to `next()`.
   * With `spansOnly`, the consumer reads code and HTML blocks, plus code, math, and HTML spans with their ranges.
   * Text events contain `""`. Blocks without a backtick, `$`, or `<` have no such span, so inline parsing is skipped.
   */
  stream(spansOnly: boolean): void {
    this.scratch = new Scratch(spansOnly);
  }

  /**
   * Whether inline items from `ix` to the block's end may contain code, math, or HTML spans.
   * Each span starts with a backtick, `$`, or `<`.
   * Blocks without a possible span are remembered, so each is scanned only once.
   */
  private spansPossible(ix: TreeIndex): boolean {
    const tree = this.tree;
    const up = tree.peekUp();
    if (up === undefined) return true;
    if (up === this.plainBlock) return false;
    const bytes = this.bytes;
    const end = Math.min(tree.end(up), bytes.length);
    for (let i = tree.start(ix); i < end; i++) {
      const b = bytes[i];
      if (b === 0x60 /* ` */ || b === 0x24 /* $ */ || b === 0x3c /* < */) return true;
    }
    this.plainBlock = up;
    return false;
  }

  static newExt(text: string, options: number): Parser {
    return new Parser(text, options);
  }

  /**
   * If a potential link has a broken reference, the callback receives its reference name.
   * Its returned pair supplies the link URL and title when defined.
   */
  static newWithBrokenLinkCallback(
    text: string,
    options: number,
    brokenLinkCallback: BrokenLinkCallback | undefined,
  ): Parser {
    return new Parser(text, options, brokenLinkCallback);
  }

  referenceDefinitions(): RefDefs {
    return this.allocs.refdefs;
  }

  /** `&self.text[start..end]`. */
  private slice(start: number, end: number): string {
    return sliceUtf8(this.text, this.bytes, start, end);
  }

  /**
   * Looks up a link label's type, URL, and title.
   * `link_ref_expansion_limit` bounds successful lookups, and each lookup consumes fuel.
   * The URL and title come from `RefDefs`; the optional `broken_link_callback` can supply a fallback.
   * The caller supplies the link type (`link` or `image`).
   * When the callback supplies the fallback, the returned link type is mapped to an unknown type.
   */
  private fetchLinkTypeUrlTitle(
    linkLabel: CowStr,
    spanStart: number,
    spanEnd: number,
    linkType: LinkType,
  ): [LinkType, CowStr, CowStr] | undefined {
    if (this.linkRefExpansionLimit === 0) {
      return undefined;
    }

    let found: [LinkType, CowStr, CowStr] | undefined;
    const matchingDef = this.allocs.refdefs.get(linkLabel);
    if (matchingDef !== undefined) {
      // found a matching definition!
      const title = matchingDef.title ?? "";
      const url = matchingDef.dest;
      found = [linkType, url, title];
    } else if (this.brokenLinkCallback !== undefined) {
      // Construct a BrokenLink struct, which will be passed to the callback
      const brokenLink = new BrokenLink({ start: spanStart, end: spanEnd }, linkType, linkLabel);
      const r = this.brokenLinkCallback(brokenLink);
      if (r !== undefined) found = [linkTypeToUnknown(linkType), r[0], r[1]];
    }
    if (found === undefined) return undefined;

    // Limit expansion from link references.
    // This isn't a problem for footnotes, because multiple references to the same one
    // reuse the same node, but links/images get their HREF/SRC copied.
    this.linkRefExpansionLimit = Math.max(
      0,
      this.linkRefExpansionLimit - (utf8Len(found[1]) + utf8Len(found[2])),
    );

    return found;
  }

  /**
   * When an item may begin inline markup, run each inline pass over the remainder of the chain.
   */
  private handleInline(): void {
    this.handleInlinePass1();
    this.handleEmphasisAndHardBreak();
  }

  /**
   * Inline HTML and code spans share precedence. Links are handled in this pass too, so their URLs are not parsed
   * as inline markup.
   */
  private handleInlinePass1(): void {
    const tree = this.tree;
    let cur = tree.cur();
    let prev: TreeIndex | undefined = undefined;

    const blockEnd = tree.end(unwrap(tree.peekUp()));
    const blockText = this.bytes.subarray(0, blockEnd);

    while (cur !== undefined) {
      let curIx: TreeIndex = cur;
      const body = tree.body(curIx);
      switch (body.t) {
        case "MaybeHtml": {
          const next = tree.next(curIx);
          const autolink = next !== undefined ? scanAutolink(blockText, tree.start(next)) : undefined;

          if (autolink !== undefined) {
            const [ix, uri, linkType] = autolink;
            const node = scanNodesToIx(tree, next, ix);
            const textNode = tree.createNodeItem(tree.start(curIx) + 1, ix - 1, TEXT);
            const linkIx = this.allocs.allocateLink(linkType, uri, "", "");
            tree.setBody(curIx, { t: "Link", link: linkIx });
            tree.setEnd(curIx, ix);
            tree.setNext(curIx, node);
            tree.setChild(curIx, textNode);
            prev = cur;
            cur = node;
            if (cur !== undefined) {
              tree.setStart(cur, Math.max(tree.start(cur), ix));
            }
            continue;
          } else {
            const inlineHtml = next !== undefined ? this.scanInlineHtml(blockText, tree.start(next)) : undefined;
            if (inlineHtml !== undefined) {
              const [span, ix] = inlineHtml;
              const node = scanNodesToIx(tree, next, ix);
              tree.setBody(
                curIx,
                span.length > 0 ? { t: "OwnedInlineHtml", cow: this.allocs.allocateCow(decodeUtf8(span)) } : IB.InlineHtml,
              );
              tree.setEnd(curIx, ix);
              tree.setNext(curIx, node);
              prev = cur;
              cur = node;
              if (cur !== undefined) {
                tree.setStart(cur, Math.max(tree.start(cur), ix));
              }
              continue;
            }
          }
          tree.setBody(curIx, TEXT);
          break;
        }
        case "MaybeMath": {
          const canOpen = body.canOpen;
          const braceContext = body.braceContext;
          if (!canOpen) {
            tree.setBody(curIx, TEXT);
            prev = cur;
            cur = tree.next(curIx);
            continue;
          }
          const curNext = tree.next(curIx);
          const isDisplay = curNext !== undefined && tree.body(curNext).t === "MaybeMath";
          let result: TreeIndex | undefined;
          if (this.mathDelims.isPopulated()) {
            // we have previously scanned all math environment delimiters,
            // so we can reuse that work
            result = this.mathDelims.find(tree, curIx, isDisplay, braceContext);
          } else {
            // we haven't previously scanned all math delimiters,
            // so walk the AST
            let scan = curNext;
            if (isDisplay) {
              // a display delimiter, `$$`, is actually two delimiters
              // skip the second one
              scan = tree.next(unwrap(scan));
            }
            let invalid = false;
            while (scan !== undefined) {
              const scanIx: TreeIndex = scan;
              const sb = tree.body(scanIx);
              if (sb.t === "MaybeMath") {
                const canClose = sb.canClose;
                const delimBraceContext = sb.braceContext;
                const sn = tree.next(scanIx);
                const delimIsDisplay = sn !== undefined && tree.body(sn).t === "MaybeMath";
                if (!invalid && delimBraceContext === braceContext) {
                  if ((!isDisplay && canClose) || (isDisplay && delimIsDisplay)) {
                    // Skip the inserted items, then resume scanning after this delimiter.
                    this.mathDelims.clear();
                    break;
                  } else {
                    // Math cannot contain $, so the current item
                    // is invalid. Keep scanning to fill math_delims.
                    invalid = true;
                  }
                }
                this.mathDelims.insert(delimIsDisplay, delimBraceContext, scanIx, canClose);
              }
              scan = tree.next(scanIx);
            }
            result = scan;
          }

          if (result !== undefined) {
            this.makeMathSpan(curIx, result);
          } else {
            tree.setBody(curIx, TEXT);
          }
          break;
        }
        case "MaybeCode": {
          let searchCount = body.backticks;
          const precededByBackslash = body.backslash;
          if (precededByBackslash) {
            searchCount -= 1;
            if (searchCount === 0) {
              tree.setBody(curIx, TEXT);
              prev = cur;
              cur = tree.next(curIx);
              continue;
            }
          }

          if (this.codeDelims.isPopulated()) {
            // we have previously scanned all codeblock delimiters,
            // so we can reuse that work
            const scanIx = this.codeDelims.find(curIx, searchCount);
            if (scanIx !== undefined) {
              this.makeCodeSpan(curIx, scanIx, precededByBackslash);
            } else {
              tree.setBody(curIx, TEXT);
            }
          } else {
            // we haven't previously scanned all codeblock delimiters,
            // so walk the AST
            let scan = searchCount > 0 ? tree.next(curIx) : undefined;
            while (scan !== undefined) {
              const scanIx: TreeIndex = scan;
              const sb = tree.body(scanIx);
              if (sb.t === "MaybeCode") {
                const delimCount = sb.backticks;
                if (searchCount === delimCount) {
                  this.makeCodeSpan(curIx, scanIx, precededByBackslash);
                  this.codeDelims.clear();
                  break;
                } else {
                  this.codeDelims.insert(delimCount, scanIx);
                }
              }
              scan = tree.next(scanIx);
            }
            if (scan === undefined) {
              tree.setBody(curIx, TEXT);
            }
          }
          break;
        }
        case "MaybeLinkOpen": {
          tree.setBody(curIx, TEXT);
          const nx = tree.next(curIx);
          const linkOpenDoubled = nx !== undefined && tree.body(nx).t === "MaybeLinkOpen";
          if (has(this.options, Options.ENABLE_WIKILINKS) && linkOpenDoubled) {
            this.wikilinkStack.pushEl(curIx, "Link");
          }
          this.linkStack.pushEl(curIx, "Link");
          break;
        }
        case "MaybeImage": {
          tree.setBody(curIx, TEXT);
          const nx = tree.next(curIx);
          const linkOpenDoubled = nx !== undefined && tree.body(nx).t === "MaybeLinkOpen";
          if (has(this.options, Options.ENABLE_WIKILINKS) && linkOpenDoubled) {
            this.wikilinkStack.pushEl(curIx, "Image");
          }
          this.linkStack.pushEl(curIx, "Image");
          break;
        }
        case "MaybeLinkClose": {
          const couldBeRef = body.couldBeRef;
          tree.setBody(curIx, TEXT);
          const tosLink = this.linkStack.pop();
          if (has(this.options, Options.ENABLE_WIKILINKS)) {
            const nx = tree.next(curIx);
            if (nx !== undefined && tree.body(nx).t === "MaybeLinkClose") {
              const node = this.handleWikilink(blockText, curIx, prev);
              if (node !== undefined) {
                prev = node;
                cur = tree.next(node);
                continue;
              }
            }
          }
          if (tosLink !== undefined) {
            const tos = tosLink;
            // Skip rendering inside a link, except when the node is an image.
            if (tos.ty !== "Image" && tree.body(unwrap(tree.peekUp())).t === "Link") {
              continue;
            }
            if (tos.ty === "Disabled") {
              continue;
            }
            const next = tree.next(curIx);
            const inlineLink = this.scanInlineLink(blockText, tree.end(curIx), next);
            if (inlineLink !== undefined) {
              const [nextIx, url, title] = inlineLink;
              const nextNode = scanNodesToIx(tree, next, nextIx);
              if (prev !== undefined) {
                tree.setNext(prev, undefined);
              }
              cur = tos.node;
              curIx = tos.node;
              const linkIx = this.allocs.allocateLink(LT.Inline, url, title, "");
              tree.setBody(curIx, tos.ty === "Image" ? { t: "Image", link: linkIx } : { t: "Link", link: linkIx });
              tree.setChild(curIx, tree.next(curIx));
              tree.setNext(curIx, nextNode);
              tree.setEnd(curIx, nextIx);
              if (nextNode !== undefined) {
                tree.setStart(nextNode, Math.max(tree.start(nextNode), nextIx));
              }

              if (tos.ty === "Link") {
                this.disableAllLinks();
              }
            } else {
              // ok, so its not an inline link. maybe it is a reference
              // to a defined link?
              const scanResult = scanReference(tree, blockText, next, this.options, this.labelBreaks, this.labelScan);
              let nodeAfterLink: TreeIndex | undefined;
              let linkType: LinkType;
              if (scanResult.kind === "LinkLabel") {
                // [label][reference]
                // Toggle reference viability of the last closing bracket,
                // so that we can skip it on future iterations in case
                // it fails in this one. In particular, we won't call
                // the broken link callback twice on one reference.
                const referenceCloseNode = scanNodesToIx(tree, next, scanResult.end - 1);
                if (referenceCloseNode === undefined) {
                  continue;
                }
                tree.setBody(referenceCloseNode, MAYBE_LINK_CLOSE_FALSE);
                nodeAfterLink = tree.next(referenceCloseNode);
                linkType = LT.Reference;
              } else if (scanResult.kind === "Collapsed") {
                // [reference][]
                // This reference has already been tried, and it's not
                // valid. Skip it.
                if (!couldBeRef) {
                  continue;
                }
                nodeAfterLink = scanResult.next;
                linkType = LT.Collapsed;
              } else {
                // [shortcut]
                //
                // [shortcut]: /blah
                if (!couldBeRef) {
                  continue;
                }
                nodeAfterLink = next;
                linkType = LT.Shortcut;
              }

              // Note: references and labels are mixed in the naming of variables
              // below.

              // (label, source_ix end); port note: locals instead of the `Option` tuple
              let hasLabel = false;
              let labelFootnote = false;
              let labelText = "";
              let labelEndIx = 0;
              if (scanResult.kind === "LinkLabel") {
                hasLabel = true;
                labelText = scanResult.label;
                labelEndIx = scanResult.end;
              } else {
                // No label? maybe it is a shortcut reference
                const labelStart = tree.end(tos.node) - 1;
                const labelEnd = tree.end(curIx);
                const r = this.labelScan;
                if (
                  scanLinkLabel(tree, this.bytes, labelStart, labelEnd, this.options, this.labelBreaks, r) &&
                  labelStart + r.len === labelEnd
                ) {
                  hasLabel = true;
                  labelFootnote = r.footnote;
                  labelText = r.label;
                  labelEndIx = labelStart + r.len;
                }
              }

              const id = labelText;

              // see if it's a footnote reference
              if (hasLabel && labelFootnote) {
                const end = labelEndIx;
                const footref = this.allocs.allocateCow(labelText);
                const def = this.allocs.footdefs.getMut(this.allocs.cows[footref] as string);
                if (def !== undefined) {
                  def.useCount += 1;
                }
                if (!hasGfmFootnotes(this.options) || this.allocs.footdefs.contains(this.allocs.cows[footref] as string)) {
                  // Footnote references from MaybeImage exclude the `!` prefix.
                  let footnoteIx: TreeIndex;
                  if (tos.ty === "Image") {
                    const t = tos.node;
                    tree.setNext(t, curIx);
                    tree.setChild(t, undefined);
                    tree.setBody(t, SYNTH_BANG);
                    tree.setStart(curIx, tree.start(t) + 1);
                    tree.setEnd(t, tree.start(t) + 1);
                    footnoteIx = curIx;
                  } else {
                    footnoteIx = tos.node;
                  }
                  // Use `next`; `node_after_link` is for collapsed links, which footnotes do not support.
                  tree.setNext(footnoteIx, next);
                  tree.setChild(footnoteIx, undefined);
                  tree.setBody(footnoteIx, { t: "FootnoteReference", cow: footref });
                  tree.setEnd(footnoteIx, end);
                  prev = footnoteIx;
                  cur = next;
                  this.linkStack.clear();
                  continue;
                }
              } else if (hasLabel) {
                const end = labelEndIx;
                const fetched = this.fetchLinkTypeUrlTitle(
                  labelText,
                  tree.start(tos.node),
                  end,
                  linkType,
                );
                if (fetched !== undefined) {
                  const [defLinkType, url, title] = fetched;
                  const linkIx = this.allocs.allocateLink(defLinkType, url, title, id);
                  const t = tos.node;
                  tree.setBody(t, tos.ty === "Image" ? { t: "Image", link: linkIx } : { t: "Link", link: linkIx });
                  const labelNode = tree.next(t);

                  // lets do some tree surgery to add the link to the tree
                  // 1st: skip the label node and close node
                  tree.setNext(t, nodeAfterLink);

                  // then, if it exists, add the label node as a child to the link node
                  if (labelNode !== cur) {
                    tree.setChild(t, labelNode);

                    // finally: disconnect list of children
                    if (prev !== undefined) {
                      tree.setNext(prev, undefined);
                    }
                  }

                  tree.setEnd(t, end);

                  // set up cur so next node will be node_after_link
                  cur = tos.node;
                  curIx = tos.node;

                  if (tos.ty === "Link") {
                    this.disableAllLinks();
                  }
                }
              }
            }
          }
          break;
        }
        default:
          break;
      }
      prev = cur;
      cur = tree.next(curIx);
    }
    this.linkStack.clear();
    this.wikilinkStack.clear();
    this.codeDelims.clear();
    this.mathDelims.clear();
  }

  /** Returns the created wikilink node, or `undefined` for malformed or unmatched input. */
  private handleWikilink(blockText: Uint8Array, curIx: TreeIndex, prev: TreeIndex | undefined): TreeIndex | undefined {
    const tree = this.tree;
    const nextIx = unwrap(tree.next(curIx));
    // Pop a candidate when this node is the closing wikilink delimiter.
    const tos = this.wikilinkStack.pop();
    if (tos !== undefined) {
      if (tos.ty === "Disabled") {
        return undefined;
      }
      const tn = tree.next(tos.node);
      const bodyNode0 = tn !== undefined ? tree.next(tn) : undefined;
      if (bodyNode0 === undefined) {
        return undefined;
      }
      const startIx = tree.start(bodyNode0);
      const endIx = tree.start(curIx);
      // Avoid underflow and an inverted slice if malformed input puts the body at or after the closing delimiter.
      if (endIx <= startIx) {
        return undefined;
      }
      let wikilink: [boolean, TreeIndex, string] | undefined;
      const pipe = scanWikilinkPipe(
        blockText,
        startIx, // bounded by closing tag
        endIx - startIx,
      );
      if (pipe !== undefined) {
        const [rest, wikitext] = pipe;
        if (wikitext.length === 0) {
          return undefined;
        }
        // [[WikiName|rest]]
        if (rest >= endIx) {
          // Empty display text has `|` immediately before `]]`.
          // Create a zero-length node so the anchor has no content.
          // This avoids capturing the closing `]` delimiter.
          const bodyNode = tree.createNode({ start: rest, end: rest, body: TEXT });
          wikilink = [true, bodyNode, wikitext];
        } else {
          const bodyNode = scanNodesToIx(tree, bodyNode0, rest);
          if (bodyNode !== undefined) {
            // Isolate the display text so later passes can format it.
            tree.setStart(bodyNode, rest);
            wikilink = [true, bodyNode, wikitext];
          } else {
            wikilink = undefined;
          }
        }
      } else {
        const wikitext = this.slice(startIx, endIx);
        if (wikitext.length === 0) {
          return undefined;
        }
        const bodyNode = tree.createNode({ start: startIx, end: endIx, body: TEXT });
        wikilink = [false, bodyNode, wikitext];
      }

      if (wikilink !== undefined) {
        const [hasPothole, bodyNode, wikiname] = wikilink;
        const linkIx = this.allocs.allocateLink({ kind: "WikiLink", hasPothole }, wikiname, "", "");
        if (prev !== undefined) {
          tree.setNext(prev, undefined);
        }
        const t = tos.node;
        if (tos.ty === "Image") {
          tree.setBody(t, { t: "Image", link: linkIx });
        } else {
          tree.setBody(t, { t: "Link", link: linkIx });
        }
        tree.setChild(t, bodyNode);
        tree.setNext(t, tree.next(nextIx));
        tree.setEnd(t, endIx + 2);
        this.disableAllLinks();
        // The deepest wikilink takes precedence. `disable_all_links`
        // leaves image openers alone, so drop the enclosing `![[` too,
        // or each of them would rescan this body as its own target.
        this.wikilinkStack.clear();
        return tos.node;
      }
    }

    return undefined;
  }

  private handleEmphasisAndHardBreak(): void {
    const tree = this.tree;
    const bytes = this.bytes;
    let prev: TreeIndex | undefined = undefined;
    let prevIx: TreeIndex;
    let cur = tree.cur();

    let singleQuoteOpen: TreeIndex | undefined = undefined;
    let doubleQuoteOpen = false;

    while (cur !== undefined) {
      let curIx: TreeIndex = cur;
      const body = tree.body(curIx);
      switch (body.t) {
        case "MaybeEmphasis": {
          let count = body.repeats;
          const canOpen = body.canOpen;
          const canClose = body.canClose;
          const runLength = count;
          const c = bytes[tree.start(curIx)] as number;
          const both = canOpen && canClose;
          if (canClose) {
            for (;;) {
              const el = this.inlineStack.findMatch(tree, c, runLength, both);
              if (el === undefined) break;
              // have a match!
              if (prev !== undefined) {
                tree.setNext(prev, undefined);
              }
              const matchCount = Math.min(count, el.count);
              // start, end are tree node indices
              let end = curIx - 1;
              let start = el.start + el.count;

              // work from the inside out
              while (start > el.start + el.count - matchCount) {
                const inc = start > el.start + el.count - matchCount + 1 ? 2 : 1;
                let ty: ItemBody;
                if (c === 0x7e /* ~ */) {
                  if (inc === 2) {
                    ty = has(this.options, Options.ENABLE_STRIKETHROUGH) ? IB.Strikethrough : TEXT;
                  } else if (has(this.options, Options.ENABLE_SUBSCRIPT)) {
                    ty = IB.Subscript;
                  } else if (has(this.options, Options.ENABLE_STRIKETHROUGH)) {
                    ty = IB.Strikethrough;
                  } else {
                    ty = TEXT;
                  }
                } else if (c === 0x5e /* ^ */) {
                  ty = has(this.options, Options.ENABLE_SUPERSCRIPT) ? IB.Superscript : TEXT;
                } else if (inc === 2) {
                  ty = IB.Strong;
                } else {
                  ty = IB.Emphasis;
                }

                const root = start - inc;
                end = end + inc;
                tree.setBody(root, ty);
                tree.setEnd(root, tree.end(end));
                tree.setChild(root, start);
                tree.setNext(root, undefined);
                start = root;
              }

              // set next for top most emph level
              prevIx = el.start + el.count - matchCount;
              prev = prevIx;
              cur = tree.next(curIx + matchCount - 1);
              tree.setNext(prevIx, cur);

              if (el.count > matchCount) {
                this.inlineStack.pushEl(el.start, el.count - matchCount, el.runLength, el.c, el.both);
              }
              count -= matchCount;
              if (count > 0) {
                curIx = unwrap(cur);
              } else {
                break;
              }
            }
          }
          if (count > 0) {
            if (canOpen) {
              this.inlineStack.pushEl(curIx, count, runLength, c, both);
            } else {
              for (let i = 0; i < count; i++) {
                tree.setBody(curIx + i, TEXT);
              }
            }
            prevIx = curIx + count - 1;
            prev = prevIx;
            cur = tree.next(prevIx);
          }
          break;
        }
        case "MaybeSmartQuote": {
          const { quote: c, canOpen, canClose } = body;
          let nb: ItemBody;
          if (c === 0x27 /* ' */) {
            if (singleQuoteOpen !== undefined && canClose) {
              tree.setBody(singleQuoteOpen, { t: "SynthesizeChar", ch: "\u2018" });
              singleQuoteOpen = undefined;
            } else if (canOpen) {
              singleQuoteOpen = curIx;
            }
            nb = { t: "SynthesizeChar", ch: "\u2019" };
          } else {
            /* double quote */
            if (canClose && doubleQuoteOpen) {
              doubleQuoteOpen = false;
              nb = { t: "SynthesizeChar", ch: "\u201d" };
            } else {
              if (canOpen && !doubleQuoteOpen) {
                doubleQuoteOpen = true;
              }
              nb = { t: "SynthesizeChar", ch: "\u201c" };
            }
          }
          tree.setBody(curIx, nb);
          prev = cur;
          cur = tree.next(curIx);
          break;
        }
        case "HardBreak": {
          if (body.backslash && tree.next(curIx) === undefined) {
            tree.setBody(curIx, SYNTH_BACKSLASH);
          }
          prev = cur;
          cur = tree.next(curIx);
          break;
        }
        default: {
          prev = cur;
          cur = tree.next(curIx);
          break;
        }
      }
    }
    this.inlineStack.popAll(tree);
  }

  private disableAllLinks(): void {
    this.linkStack.disableAllLinks();
    this.wikilinkStack.disableAllLinks();
  }

  /** Returns next byte index, url and title. `underlying` is the block's text (`&self.text[..block_end]`). */
  private scanInlineLink(
    underlying: Uint8Array,
    ix: number,
    node: TreeIndex | undefined,
  ): [number, CowStr, CowStr] | undefined {
    if (underlying[ix] !== 0x28 /* ( */) {
      return undefined;
    }
    ix += 1;

    const scanSeparator = (i: number): number => {
      i += scanWhileWhitespaceNoNl(underlying, i);
      const bl = scanEolAt(underlying, i);
      if (bl !== undefined) {
        i += bl;
        i += skipContainerPrefixes(this.tree, underlying.subarray(i), this.options);
      }
      i += scanWhileWhitespaceNoNl(underlying, i);
      return i;
    };

    ix = scanSeparator(ix);

    const linkDest = scanLinkDest(underlying, ix, LINK_MAX_NESTED_PARENS);
    if (linkDest === undefined) return undefined;
    const [destLength, rawDest] = linkDest;
    const dest = unescape(rawDest, treeIsInTable(this.tree));
    ix += destLength;

    ix = scanSeparator(ix);

    let title: CowStr;
    const t = this.scanLinkTitle(underlying, ix, node);
    if (t !== undefined) {
      ix += t[0];
      ix = scanSeparator(ix);
      title = t[1];
    } else {
      title = "";
    }
    if (underlying[ix] !== 0x29 /* ) */) {
      return undefined;
    }
    ix += 1;

    return [ix, dest, title];
  }

  /** returns (bytes scanned, title cow) */
  private scanLinkTitle(bytes: Uint8Array, startIx: number, node: TreeIndex | undefined): [number, CowStr] | undefined {
    const b0 = bytes[startIx];
    let open: number;
    if (b0 === 0x27 || b0 === 0x22 || b0 === 0x28) {
      open = b0;
    } else {
      return undefined;
    }
    const close = open === 0x28 ? 0x29 : open;

    const title: string[] = [];
    let mark = startIx + 1;
    let i = startIx + 1;

    while (i < bytes.length) {
      const c = bytes[i] as number;

      if (c === close) {
        // Rust returns `text[mark..i]` directly when nothing was pushed yet; the string is the same.
        title.push(this.slice(mark, i));
        return [i - startIx + 1, title.join("")];
      }
      if (c === open) {
        return undefined;
      }

      if (c === 0x0a || c === 0x0d) {
        const nodeIx = scanNodesToIx(this.tree, node, i + 1);
        if (nodeIx !== undefined) {
          if (this.tree.start(nodeIx) > i) {
            title.push(this.slice(mark, i));
            title.push("\n");
            i = this.tree.start(nodeIx);
            mark = i;
            continue;
          }
        }
      }
      if (c === 0x26 /* & */) {
        const [n, value] = scanEntity(bytes.subarray(i));
        if (value !== undefined) {
          title.push(this.slice(mark, i));
          title.push(value);
          i += n;
          mark = i;
          continue;
        }
      }
      if (
        c === 0x5c &&
        i + 2 < bytes.length &&
        bytes[i + 1] === 0x5c &&
        bytes[i + 2] === 0x7c &&
        treeIsInTable(this.tree)
      ) {
        // this runs if there are an even number of pipes in a table
        // if it's odd, then it gets parsed as normal
        title.push(this.slice(mark, i));
        i += 2;
        mark = i;
      }
      if (c === 0x5c && i + 1 < bytes.length && isAsciiPunctuation(bytes[i + 1] as number)) {
        title.push(this.slice(mark, i));
        i += 1;
        mark = i;
      }

      i += 1;
    }

    return undefined;
  }

  private makeMathSpan(open: TreeIndex, close: TreeIndex): void {
    const tree = this.tree;
    const on = tree.next(open);
    const startIsDisplay = on !== undefined && on !== close && tree.body(on).t === "MaybeMath";
    const cn = tree.next(close);
    const endIsDisplay = cn !== undefined && tree.body(cn).t === "MaybeMath";
    const isDisplay = startIsDisplay && endIsDisplay;
    if (isDisplay) {
      // This unwrap() can't panic, because if the next variable were None, end_is_display would be None
      close = unwrap(tree.next(close));
      tree.setNext(open, close);
      tree.setEnd(open, tree.end(open) + 1);
      tree.setStart(close, tree.start(close) - 1);
    } else {
      if (tree.end(open) === tree.start(close)) {
        // inline math spans cannot be empty
        tree.setBody(open, TEXT);
        return;
      }
      tree.setNext(open, close);
    }
    const spanStart = tree.end(open);
    const spanEnd = tree.start(close);

    const bytes = this.bytes;
    let buf: string[] | undefined;
    let inTable: boolean | undefined;

    let startIx = spanStart;
    let ix = spanStart;
    while (ix < spanEnd) {
      const c = bytes[ix] as number;
      if (c === 0x0d || c === 0x0a) {
        ix += 1;
        buf ??= [];
        buf.push(this.slice(startIx, ix));
        ix += skipContainerPrefixes(tree, bytes.subarray(ix, spanEnd), this.options);
        startIx = ix;
      } else if (c === 0x5c && ix + 1 < spanEnd && bytes[ix + 1] === 0x7c && (inTable ??= treeIsInTable(tree))) {
        buf ??= [];
        buf.push(this.slice(startIx, ix));
        buf.push("|");
        ix += 2;
        startIx = ix;
      } else {
        ix += 1;
      }
    }

    let cow: string;
    if (buf !== undefined) {
      buf.push(this.slice(startIx, spanEnd));
      cow = buf.join("");
    } else {
      cow = this.slice(spanStart, spanEnd);
    }

    tree.setBody(open, { t: "Math", cow: this.allocs.allocateCow(cow), display: isDisplay });
    tree.setEnd(open, tree.end(close));
    tree.setNext(open, tree.next(close));
  }

  /**
   * Make a code span.
   *
   * Both `open` and `close` are matching MaybeCode items.
   */
  private makeCodeSpan(open: TreeIndex, close: TreeIndex, precedingBackslash: boolean): void {
    const tree = this.tree;
    const spanStart = tree.end(open);
    const spanEnd = tree.start(close);
    let buf: string[] | undefined;

    const bytes = this.bytes;
    let inTable: boolean | undefined;
    let startIx = spanStart;
    let ix = spanStart;
    while (ix < spanEnd) {
      const c = bytes[ix] as number;
      if (c === 0x0d || c === 0x0a) {
        buf ??= [];
        buf.push(this.slice(startIx, ix));
        buf.push(" ");
        ix += 1;
        ix += skipContainerPrefixes(tree, bytes.subarray(ix, spanEnd), this.options);
        startIx = ix;
      } else if (c === 0x5c && ix + 1 < spanEnd && bytes[ix + 1] === 0x7c && (inTable ??= treeIsInTable(tree))) {
        buf ??= [];
        buf.push(this.slice(startIx, ix));
        buf.push("|");
        ix += 2;
        startIx = ix;
      } else {
        ix += 1;
      }
    }

    let s: string;
    if (buf !== undefined) {
      buf.push(this.slice(startIx, spanEnd));
      s = buf.join("");
    } else {
      s = this.slice(spanStart, spanEnd);
    }
    const opening = s.charCodeAt(0) === 0x20;
    const closing = s.length > 0 && s.charCodeAt(s.length - 1) === 0x20;
    let allSpaces = true;
    for (let i = 0; i < s.length; i++) {
      if (s.charCodeAt(i) !== 0x20) {
        allSpaces = false;
        break;
      }
    }

    let cow: CowStr;
    if (!allSpaces && opening && closing) {
      // `buf.remove(0); buf.pop()` or `spanned_text[1..(len - 1).max(1)]`: drop the first and last space.
      cow = s.slice(1, Math.max(s.length - 1, 1));
    } else {
      cow = s;
    }

    if (precedingBackslash) {
      tree.setBody(open, TEXT_ESCAPED);
      tree.setEnd(open, tree.start(open) + 1);
      tree.setNext(open, close);
      tree.setBody(close, { t: "Code", cow: this.allocs.allocateCow(cow) });
      tree.setStart(close, tree.start(open) + 1);
    } else {
      tree.setBody(open, { t: "Code", cow: this.allocs.allocateCow(cow) });
      tree.setEnd(open, tree.end(close));
      tree.setNext(open, tree.next(close));
    }
  }

  /**
   * On success, returns a buffer containing the inline html and byte offset.
   * When no bytes were skipped, the buffer will be empty and the html can be
   * represented as a subslice of the input string.
   */
  private scanInlineHtml(bytes: Uint8Array, ix: number): [Uint8Array, number] | undefined {
    if (ix >= bytes.length) return undefined;
    const c = bytes[ix];
    if (c === 0x21 /* ! */) {
      const r = scanInlineHtmlComment(bytes, ix + 1, this.htmlScanGuard);
      return r === undefined ? undefined : [EMPTY_BYTES, r];
    } else if (c === 0x3f /* ? */) {
      const r = scanInlineHtmlProcessing(bytes, ix + 1, this.htmlScanGuard);
      return r === undefined ? undefined : [EMPTY_BYTES, r];
    } else {
      const r = scanHtmlBlockInner(
        // Subtract 1 to include the < character
        bytes.subarray(ix - 1),
        (b: Uint8Array) => skipContainerPrefixes(this.tree, b, this.options),
      );
      if (r === undefined) return undefined;
      const [span, i] = r;
      return [toBytes(span), i + ix - 1];
    }
  }

  /**
   * Consumes the event iterator and produces an iterator that produces
   * `(Event, Range)` pairs, where the `Range` value maps to the corresponding
   * range in the markdown source.
   */
  intoOffsetIter(): OffsetIter {
    return new OffsetIter(this);
  }

  /** `Iterator::next`: the next event, or `undefined` at the end. Its source range is `lastStart..lastEnd`. */
  next(): Event | undefined {
    const tree = this.tree;
    for (;;) {
      const curIx0 = tree.cur();
      if (curIx0 === undefined) {
        const ix = tree.pop();
        if (ix === undefined) {
          // the end: the tree's columns can serve the next parser
          tree.release();
          return undefined;
        }
        const body = tree.body(ix);
        if (body.t === "TightParagraph") {
          // tight paragraphs emit nothing
          tree.nextSibling(ix);
          continue;
        }
        const event = bodyToEndEvent(body);
        tree.nextSibling(ix);
        this.lastStart = tree.start(ix);
        this.lastEnd = tree.end(ix);
        return event;
      }
      let curIx: TreeIndex | undefined = curIx0;
      if (tree.body(curIx0).t === "TightParagraph") {
        // tight paragraphs emit nothing
        tree.push();
        curIx = tree.cur();
      }
      if (curIx === undefined) return undefined;
      if (isMaybeInline(tree.body(curIx))) {
        if (this.scratch !== undefined && this.scratch.spansOnly && !this.spansPossible(curIx)) {
          // nothing in the rest of this block can become a code, math or HTML span: skip the unresolved item
          tree.nextSibling(curIx);
          continue;
        }
        this.handleInline();
      }

      const start = tree.start(curIx);
      const end = tree.end(curIx);
      const body = tree.body(curIx);
      const scratch = this.scratch;
      const event =
        (scratch !== undefined ? scratch.event(start, end, body, this.text, this.bytes, this.allocs) : undefined) ??
        itemToEvent(start, end, body, this.text, this.bytes, this.allocs);
      if (event.kind === "Start") {
        tree.push();
      } else {
        tree.nextSibling(curIx);
      }
      this.lastStart = start;
      this.lastEnd = end;
      return event;
    }
  }

  [Symbol.iterator](): Iterator<Event> {
    return {
      next: (): IteratorResult<Event> => {
        const ev = this.next();
        return ev === undefined ? { done: true, value: undefined } : { done: false, value: ev };
      },
    };
  }
}

const EMPTY_BYTES = new Uint8Array(0);

/** A `Vec<u8>` from a scanner as bytes. */
function toBytes(span: Uint8Array | ArrayLike<number>): Uint8Array {
  return span instanceof Uint8Array ? span : Uint8Array.from(span);
}

/** `scan_while(&bytes[ix..], is_ascii_whitespace_no_nl)`. */
function scanWhileWhitespaceNoNl(bytes: Uint8Array, ix: number): number {
  let i = ix;
  for (;;) {
    const c = bytes[i];
    if (c === 0x09 || c === 0x0b || c === 0x0c || c === 0x20) i++;
    else return i - ix;
  }
}

/** `scan_eol(&bytes[ix..])`. */
function scanEolAt(bytes: Uint8Array, ix: number): number | undefined {
  if (ix >= bytes.length) return 0;
  const c = bytes[ix];
  if (c === 0x0a) return 1;
  if (c === 0x0d) return bytes[ix + 1] === 0x0a ? 2 : 1;
  return undefined;
}

/** Returns number of containers scanned. */
export function scanContainers(tree: Tree, lineStart: LineStart, options: number, updateFlags: boolean): number {
  let i = 0;
  const spine = tree.walkSpine();
  const spineLen = spine.length;
  let k = 0;
  while (k < spineLen) {
    const nodeIx = spine[k] as TreeIndex;
    k += 1;
    const body = tree.body(nodeIx);
    if ((body.t === "List" || body.t === "DefinitionList") && updateFlags) {
      // Avoid quadratic behavior caused by deeply nested lists
      // for each blank line.
      if (lineStart.isAtEol()) {
        if ((body.flags & ListFlags.LAST_LINE_EMPTY) !== 0 && lineStart.remainingSpace() === 0) {
          // After a blank line, only indented children can be nested in this container.
          // Blockquotes and blockquote-like children are not nested here, so every child passes.
          return tree.spineLen();
        } else {
          body.flags |= ListFlags.LAST_LINE_EMPTY;
        }
      } else {
        body.flags &= ~ListFlags.LAST_LINE_EMPTY;
      }
    } else if (body.t === "BlockQuote") {
      const save = lineStart.clone();
      lineStart.scanSpace(3);
      if (!lineStart.scanBlockquoteMarker()) {
        lineStart.restore(save);
        break;
      }
    } else if (body.t === "ListItem" || body.t === "DefinitionListDefinition") {
      const save = lineStart.clone();
      if (!lineStart.scanSpace(body.indent) && !lineStart.isAtEol()) {
        lineStart.restore(save);
        break;
      }
    } else if (body.t === "FootnoteDefinition" && hasGfmFootnotes(options)) {
      const save = lineStart.clone();
      if (!lineStart.scanSpace(4) && !lineStart.isAtEol()) {
        lineStart.restore(save);
        break;
      }
    }
    i += 1;
  }
  // The containers after the one that did not match (the same spine iterator in Rust) lose LAST_LINE_EMPTY.
  while (k < spineLen) {
    const body = tree.body(spine[k] as TreeIndex);
    k += 1;
    if (body.t === "List" || body.t === "DefinitionList") {
      body.flags &= ~ListFlags.LAST_LINE_EMPTY;
    }
  }
  return i;
}

export function skipContainerPrefixes(tree: Tree, bytes: Uint8Array, options: number): number {
  const lineStart = new LineStart(bytes);
  scanContainers(tree, lineStart, options, false);
  return lineStart.bytesScanned();
}

/** `impl Tree { fn append_text }`. */
export function treeAppendText(tree: Tree, start: number, end: number, backslashEscaped: boolean): void {
  if (end > start) {
    const ix = tree.cur();
    if (ix !== undefined) {
      if (tree.end(ix) === start && tree.body(ix).t === "Text") {
        tree.setEnd(ix, end);
        return;
      }
    }
    tree.appendItem(start, end, backslashEscaped ? TEXT_ESCAPED : TEXT);
  }
}

function mightBeInTable(body: ItemBody): boolean {
  const t = body.t;
  return isInline(body) || t === "TableHead" || t === "TableRow" || t === "TableCell";
}

/**
 * Returns whether the current node is inside a table.
 * The table itself is not inside a table, but its rows, head, and cells are.
 * Inline parsing can check those child nodes without inspecting the table node.
 */
export function treeIsInTable(tree: Tree): boolean {
  const spine = tree.walkSpine();
  for (let k = spine.length - 1; k >= 0; k--) {
    const body = tree.body(spine[k] as TreeIndex);
    if (body.t === "Table") {
      return true;
    }
    if (!mightBeInTable(body)) {
      return false;
    }
  }
  return false;
}

interface InlineEl {
  /** offset of tree node */
  start: TreeIndex;
  /** number of delimiters available for matching */
  count: number;
  /** length of the run that these delimiters came from */
  runLength: number;
  /** b'*', b'_', or b'~' */
  c: number;
  /** can both open and close */
  both: boolean;
}

export class InlineStack {
  // The elements as columns (`stack` in Rust): tree index, count, run length and `c | both << 8` of each.
  starts = new IntVec();
  counts = new IntVec();
  runs = new IntVec();
  keys = new IntVec();
  // Lower bounds for matching indices in the stack. For example
  // a strikethrough delimiter will never match with any element
  // in the stack with index smaller than
  // `lower_bounds[InlineStack::TILDES]`.
  lowerBounds: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0];

  /**
   * These are indices into the lower bounds array.
   * Not both refers to the property that the delimiter can not both
   * be opener as a closer.
   */
  static readonly UNDERSCORE_NOT_BOTH = 0;
  static readonly ASTERISK_NOT_BOTH = 1;
  static readonly ASTERISK_BASE = 2;
  static readonly TILDES = 5;
  static readonly UNDERSCORE_BASE = 6;

  /** `stack.len()`. */
  get length(): number {
    return this.starts.length;
  }

  popAll(tree: Tree): void {
    const n = this.starts.length;
    for (let k = 0; k < n; k++) {
      const start = this.starts.get(k);
      const count = this.counts.get(k);
      for (let i = 0; i < count; i++) {
        tree.setBody(start + i, TEXT);
      }
    }
    this.starts.clear();
    this.counts.clear();
    this.runs.clear();
    this.keys.clear();
    this.lowerBounds.fill(0);
  }

  getLowerbound(c: number, count: number, both: boolean): number {
    const lb = this.lowerBounds;
    if (c === 0x5f /* _ */) {
      const mod3Lower = lb[InlineStack.UNDERSCORE_BASE + (count % 3)] as number;
      return both ? mod3Lower : Math.min(mod3Lower, lb[InlineStack.UNDERSCORE_NOT_BOTH] as number);
    } else if (c === 0x2a /* * */) {
      const mod3Lower = lb[InlineStack.ASTERISK_BASE + (count % 3)] as number;
      return both ? mod3Lower : Math.min(mod3Lower, lb[InlineStack.ASTERISK_NOT_BOTH] as number);
    } else {
      return lb[InlineStack.TILDES] as number;
    }
  }

  setLowerbound(c: number, count: number, both: boolean, newBound: number): void {
    const lb = this.lowerBounds;
    if (c === 0x5f) {
      lb[InlineStack.UNDERSCORE_BASE + (count % 3)] = newBound;
      if (!both) {
        lb[InlineStack.UNDERSCORE_NOT_BOTH] = newBound;
      }
    } else if (c === 0x2a) {
      lb[InlineStack.ASTERISK_BASE + (count % 3)] = newBound;
      if (!both) {
        lb[InlineStack.ASTERISK_NOT_BOTH] = newBound;
      }
    } else {
      lb[InlineStack.TILDES] = newBound;
    }
  }

  truncate(newBound: number): void {
    this.starts.truncate(newBound);
    this.counts.truncate(newBound);
    this.runs.truncate(newBound);
    this.keys.truncate(newBound);
    const lb = this.lowerBounds;
    for (let k = 0; k < lb.length; k++) {
      if ((lb[k] as number) > newBound) {
        lb[k] = newBound;
      }
    }
  }

  findMatch(tree: Tree, c: number, runLength: number, both: boolean): InlineEl | undefined {
    const len = this.starts.length;
    const lowerbound = Math.min(len, this.getLowerbound(c, runLength, both));
    // `rfind` over `stack[lowerbound..]`.
    const keys = this.keys;
    const runs = this.runs;
    const tilde = c === 0x7e;
    const anyRun = runLength % 3 === 0;
    let matchingIx = -1;
    for (let k = len - 1; k >= lowerbound; k--) {
      const key = keys.get(k);
      if ((key & 0xff) !== c) continue;
      const elRun = runs.get(k);
      if (tilde && runLength !== elRun) continue;
      if (anyRun || (runLength + elRun) % 3 !== 0 || (!both && (key & 0x100) === 0)) {
        matchingIx = k;
        break;
      }
    }

    if (matchingIx >= 0) {
      const key = keys.get(matchingIx);
      const matchingEl: InlineEl = {
        start: this.starts.get(matchingIx),
        count: this.counts.get(matchingIx),
        runLength: runs.get(matchingIx),
        c: key & 0xff,
        both: (key & 0x100) !== 0,
      };
      for (let k = matchingIx + 1; k < len; k++) {
        const start = this.starts.get(k);
        const count = this.counts.get(k);
        for (let i = 0; i < count; i++) {
          tree.setBody(start + i, TEXT);
        }
      }
      this.truncate(matchingIx);
      return matchingEl;
    } else {
      this.setLowerbound(c, runLength, both, len);
      return undefined;
    }
  }

  trimLowerBound(ix: number): void {
    this.lowerBounds[ix] = Math.min(this.lowerBounds[ix] as number, this.starts.length);
  }

  push(el: InlineEl): void {
    this.pushEl(el.start, el.count, el.runLength, el.c, el.both);
  }

  /** `push(InlineEl { start, count, run_length, c, both })` without the element object. */
  pushEl(start: TreeIndex, count: number, runLength: number, c: number, both: boolean): void {
    if (c === 0x7e) {
      this.trimLowerBound(InlineStack.TILDES);
    }
    this.starts.push(start);
    this.counts.push(count);
    this.runs.push(runLength);
    this.keys.push(c | (both ? 0x100 : 0));
  }
}

type RefScan =
  /** label, source ix of label end */
  | { kind: "LinkLabel"; label: CowStr; end: number }
  /** contains next node index */
  | { kind: "Collapsed"; next: TreeIndex | undefined }
  | { kind: "UnexpectedFootnote" }
  | { kind: "Failed" };

const REF_SCAN_FAILED: RefScan = { kind: "Failed" };
const REF_SCAN_UNEXPECTED_FOOTNOTE: RefScan = { kind: "UnexpectedFootnote" };

/**
 * Skips forward within a block to a node which spans (ends inclusive) the given
 * index into the source.
 */
function scanNodesToIx(tree: Tree, node: TreeIndex | undefined, ix: number): TreeIndex | undefined {
  while (node !== undefined) {
    if (tree.end(node) <= ix) {
      node = tree.next(node);
    } else {
      break;
    }
  }
  return node;
}

const NO_LINEBREAKS: LinebreakHandler = () => undefined;

/**
 * Scans an inline link label, which cannot be interrupted.
 * Returns number of bytes (including brackets) and label on success.
 * `bytes` is the UTF-8 text starting at the label (Rust `&str`).
 */
function scanLinkLabel(
  tree: Tree,
  bytes: Uint8Array,
  from: number,
  to: number,
  options: number,
  linebreakHandler: LinebreakHandler,
  out: LabelScan,
): boolean {
  // Port note: the label text is `bytes[from..to]` (Rust takes that `&str`). Rust returns
  // `Option<(usize, ReferenceLabel)>`; here `out` receives the pair and the result says whether there is one.
  if (to - from < 2 || bytes[from] !== 0x5b /* [ */) {
    return false;
  }
  if (
    has(options, Options.ENABLE_FOOTNOTES) &&
    bytes[from + 1] === 0x5e /* ^ */ &&
    (from + 2 >= to || bytes[from + 2] !== 0x5d) /* ] */
  ) {
    const handler = hasGfmFootnotes(options) ? NO_LINEBREAKS : linebreakHandler;
    const r = scanLinkLabelRest(bytes, handler, treeIsInTable(tree), from + 2, to);
    if (r !== undefined) {
      out.len = r[0] + 2;
      out.footnote = true;
      out.label = r[1];
      return true;
    }
  }
  const r = scanLinkLabelRest(bytes, linebreakHandler, treeIsInTable(tree), from + 1, to);
  if (r === undefined) return false;
  out.len = r[0] + 1;
  out.footnote = false;
  out.label = r[1];
  return true;
}

/** `(usize, ReferenceLabel)`: a scanned link label's length in bytes, and its text and kind. */
interface LabelScan {
  len: number;
  footnote: boolean;
  label: string;
}

function scanReference(
  tree: Tree,
  text: Uint8Array,
  cur: TreeIndex | undefined,
  options: number,
  linebreakHandler: LinebreakHandler,
  scratch: LabelScan,
): RefScan {
  if (cur === undefined) return REF_SCAN_FAILED;
  const curIx = cur;
  const start = tree.start(curIx);

  if (text[start] === 0x5b && text[start + 1] === 0x5d && start + 1 < text.length) {
    // Note: this unwrap deserves a closer look.
    const closingNode = unwrap(tree.next(curIx));
    return { kind: "Collapsed", next: tree.next(closingNode) };
  } else {
    if (!scanLinkLabel(tree, text, start, text.length, options, linebreakHandler, scratch)) return REF_SCAN_FAILED;
    if (!scratch.footnote) return { kind: "LinkLabel", label: scratch.label, end: start + scratch.len };
    return REF_SCAN_UNEXPECTED_FOOTNOTE;
  }
}

type LinkStackTy = "Link" | "Image" | "Disabled";

interface LinkStackEl {
  node: TreeIndex;
  ty: LinkStackTy;
}

const LINK_STACK_TYS: readonly LinkStackTy[] = ["Link", "Image", "Disabled"];

export class LinkStack {
  // The elements as columns (`inner` in Rust): tree index and type (index into `LINK_STACK_TYS`) of each.
  nodes = new IntVec();
  tys = new IntVec();
  disabledIx = 0;
  private readonly popped: LinkStackEl = { node: 0, ty: "Link" };

  push(el: LinkStackEl): void {
    this.pushEl(el.node, el.ty);
  }

  /** `push(LinkStackEl { node, ty })` without the element object. */
  pushEl(node: TreeIndex, ty: LinkStackTy): void {
    this.nodes.push(node);
    this.tys.push(ty === "Link" ? 0 : ty === "Image" ? 1 : 2);
  }

  /** The top element, removed; the returned object is this stack's own and the next `pop` reuses it. */
  pop(): LinkStackEl | undefined {
    const node = this.nodes.pop();
    const ty = this.tys.pop();
    this.disabledIx = Math.min(this.disabledIx, this.nodes.length);
    if (node === undefined || ty === undefined) return undefined;
    const el = this.popped;
    el.node = node;
    el.ty = LINK_STACK_TYS[ty] as LinkStackTy;
    return el;
  }

  clear(): void {
    this.nodes.clear();
    this.tys.clear();
    this.disabledIx = 0;
  }

  disableAllLinks(): void {
    const tys = this.tys;
    for (let k = this.disabledIx; k < tys.length; k++) {
      if (tys.get(k) === 0) {
        tys.set(k, 2);
      }
    }
    this.disabledIx = tys.length;
  }
}

/** Contains the destination URL, title and source span of a reference definition. */
export class LinkDef {
  dest: CowStr;
  title: CowStr | undefined;
  span: Range;

  constructor(dest: CowStr, title: CowStr | undefined, span: Range) {
    this.dest = dest;
    this.title = title;
    this.span = span;
  }

  intoStatic(): LinkDef {
    return new LinkDef(this.dest, this.title, { start: this.span.start, end: this.span.end });
  }
}

/** Contains the destination URL, title and source span of a reference definition. */
export class FootnoteDef {
  useCount: number;

  constructor(useCount: number) {
    this.useCount = useCount;
  }
}

/** A `VecDeque` with amortized O(1) `push_back`/`pop_front`, and `push_front` right after a `pop_front`. */
class Deque<T> {
  private items: T[] = [];
  private head = 0;

  pushBack(v: T): void {
    this.items.push(v);
  }

  popFront(): T | undefined {
    if (this.head >= this.items.length) return undefined;
    const v = this.items[this.head] as T;
    this.head += 1;
    if (this.head === this.items.length) {
      this.items.length = 0;
      this.head = 0;
    }
    return v;
  }

  pushFront(v: T): void {
    if (this.head > 0) {
      this.head -= 1;
      this.items[this.head] = v;
    } else {
      this.items.unshift(v);
    }
  }
}

/**
 * Tracks tree indices of code span delimiters of each length. It should prevent
 * quadratic scanning behaviours by providing (amortized) constant time lookups.
 */
export class CodeDelims {
  inner: Map<number, Deque<TreeIndex>> = new Map();
  seenFirst = false;

  insert(count: number, ix: TreeIndex): void {
    if (this.seenFirst) {
      let q = this.inner.get(count);
      if (q === undefined) {
        q = new Deque();
        this.inner.set(count, q);
      }
      q.pushBack(ix);
    } else {
      // Skip the first insert, since that delimiter will always
      // be an opener and not a closer.
      this.seenFirst = true;
    }
  }

  isPopulated(): boolean {
    return this.inner.size > 0;
  }

  find(openIx: TreeIndex, count: number): TreeIndex | undefined {
    const q = this.inner.get(count);
    if (q === undefined) return undefined;
    for (;;) {
      const ix = q.popFront();
      if (ix === undefined) return undefined;
      if (ix > openIx) {
        return ix;
      }
    }
  }

  clear(): void {
    this.inner.clear();
    this.seenFirst = false;
  }
}

/**
 * Tracks brace contexts and delimiter length for math delimiters.
 * Provides amortized constant-time lookups.
 */
export class MathDelims {
  /** brace context → (tree index, can close, is display), packed as `ix * 4 + can_close * 2 + is_display`. */
  inner: Map<number, Deque<number>> = new Map();

  insert(delimIsDisplay: boolean, braceContext: number, ix: TreeIndex, canClose: boolean): void {
    let q = this.inner.get(braceContext);
    if (q === undefined) {
      q = new Deque();
      this.inner.set(braceContext, q);
    }
    q.pushBack(ix * 4 + (canClose ? 2 : 0) + (delimIsDisplay ? 1 : 0));
  }

  isPopulated(): boolean {
    return this.inner.size > 0;
  }

  find(tree: Tree, openIx: TreeIndex, isDisplay: boolean, braceContext: number): TreeIndex | undefined {
    const q = this.inner.get(braceContext);
    if (q === undefined) return undefined;
    for (;;) {
      const e = q.popFront();
      if (e === undefined) break;
      const ix = Math.floor(e / 4);
      const canClose0 = (e & 2) !== 0;
      const delimIsDisplay = (e & 1) !== 0;
      if (ix <= openIx || (isDisplay && tree.next(openIx) === ix)) {
        continue;
      }
      const canClose = canClose0 && tree.end(openIx) !== tree.start(ix);
      if ((!isDisplay && canClose) || (isDisplay && delimIsDisplay)) {
        return ix;
      }
      // if we can't use it, leave it in the queue as a tombstone for the next
      // thing that tries to match it
      q.pushFront(ix * 4 + (canClose ? 2 : 0) + (delimIsDisplay ? 1 : 0));
      break;
    }
    return undefined;
  }

  clear(): void {
    this.inner.clear();
  }
}

/** Used by the heading attributes extension. */
export class HeadingAttributes {
  id: CowStr | undefined;
  classes: CowStr[];
  attrs: [CowStr, CowStr | undefined][];

  constructor(id: CowStr | undefined, classes: CowStr[], attrs: [CowStr, CowStr | undefined][]) {
    this.id = id;
    this.classes = classes;
    this.attrs = attrs;
  }
}

/**
 * Keeps track of the reference definitions defined in the document.
 * Rust `RefDefs(HashMap<LinkLabel, LinkDef>)`: `map` is keyed by `uniCaseKey(label)` and keeps the label as
 * written next to its definition.
 */
export class RefDefs {
  map: Map<string, [LinkLabel, LinkDef]> = new Map();

  static default(): RefDefs {
    return new RefDefs();
  }

  /** Performs a lookup on reference label using unicode case folding. */
  get(key: string): LinkDef | undefined {
    if (this.map.size === 0) return undefined;
    return this.map.get(uniCaseKey(key))?.[1];
  }

  /** Provides an iterator over all the document's reference definitions. */
  *iter(): IterableIterator<[string, LinkDef]> {
    for (const [label, def] of this.map.values()) {
      yield [label, def];
    }
  }

  /** `self.0.entry(label).or_insert(def)`: keeps the first definition of a label; returns the stored one. */
  entryOrInsert(label: LinkLabel, def: LinkDef): LinkDef {
    const key = uniCaseKey(label);
    const existing = this.map.get(key);
    if (existing !== undefined) return existing[1];
    this.map.set(key, [label, def]);
    return def;
  }

  /** `self.0.contains_key(&UniCase::new(label))`. */
  containsKey(label: string): boolean {
    return this.map.has(uniCaseKey(label));
  }
}

/**
 * Keeps track of the footnote definitions defined in the document.
 * Rust `FootnoteDefs(HashMap<FootnoteLabel, FootnoteDef>)`, keyed by `uniCaseKey(label)` here.
 */
export class FootnoteDefs {
  map: Map<string, FootnoteDef> = new Map();

  static default(): FootnoteDefs {
    return new FootnoteDefs();
  }

  /** Performs a lookup on reference label using unicode case folding. */
  contains(key: string): boolean {
    return this.map.has(uniCaseKey(key));
  }

  /** Performs a lookup on reference label using unicode case folding. */
  getMut(key: CowStr): FootnoteDef | undefined {
    return this.map.get(uniCaseKey(key));
  }

  /** `self.0.insert(UniCase::new(label), def)`: returns the previous definition, if any. */
  insert(label: string, def: FootnoteDef): FootnoteDef | undefined {
    const key = uniCaseKey(label);
    const prev = this.map.get(key);
    this.map.set(key, def);
    return prev;
  }
}

/** A link allocation: `(LinkType, url, title, id)`. */
export type LinkAlloc = [LinkType, CowStr, CowStr, CowStr];

export class Allocations {
  refdefs: RefDefs;
  footdefs: FootnoteDefs;
  links: LinkAlloc[];
  cows: CowStr[];
  alignments: Alignment[][];
  headings: HeadingAttributes[];

  constructor() {
    this.refdefs = new RefDefs();
    this.footdefs = new FootnoteDefs();
    this.links = [];
    this.cows = [];
    this.alignments = [];
    this.headings = [];
  }

  allocateCow(cow: CowStr): number {
    const ix = this.cows.length;
    this.cows.push(cow);
    return ix;
  }

  allocateLink(ty: LinkType, url: CowStr, title: CowStr, id: CowStr): number {
    const ix = this.links.length;
    this.links.push([ty, url, title, id]);
    return ix;
  }

  allocateAlignment(alignment: Alignment[]): number {
    const ix = this.alignments.length;
    this.alignments.push(alignment);
    return ix;
  }

  /** Returns a non-zero `HeadingIndex` (the position plus one). */
  allocateHeading(attrs: HeadingAttributes): number {
    const ix = this.headings.length;
    this.headings.push(attrs);
    return ix + 1;
  }

  takeCow(ix: number): CowStr {
    const v = this.cows[ix] as CowStr;
    this.cows[ix] = "";
    return v;
  }

  takeLink(ix: number): LinkAlloc {
    const v = this.links[ix] as LinkAlloc;
    this.links[ix] = [LT.ShortcutUnknown, "", "", ""];
    return v;
  }

  takeAlignment(ix: number): Alignment[] {
    const v = this.alignments[ix] as Alignment[];
    this.alignments[ix] = [];
    return v;
  }

  /** `allocs[CowIndex]`. */
  cow(ix: number): CowStr {
    return this.cows[ix] as CowStr;
  }

  /** `allocs[LinkIndex]`. */
  link(ix: number): LinkAlloc {
    return this.links[ix] as LinkAlloc;
  }

  /** `allocs[AlignmentIndex]`. */
  alignment(ix: number): Alignment[] {
    return this.alignments[ix] as Alignment[];
  }

  /** `allocs[HeadingIndex]`. */
  heading(ix: number): HeadingAttributes {
    return this.headings[ix - 1] as HeadingAttributes;
  }
}

/**
 * A struct containing information on the reachability of certain inline HTML
 * elements. In particular, for cdata elements (`<![CDATA[`), processing
 * elements (`<?`) and declarations (`<!DECLARATION`). The respectives usizes
 * represent the indices before which a scan will always fail and can hence
 * be skipped.
 */
export class HtmlScanGuard {
  cdata = 0;
  processing = 0;
  declaration = 0;
  comment = 0;

  static default(): HtmlScanGuard {
    return new HtmlScanGuard();
  }
}

/** Iterates over markdown events with their corresponding source ranges. */
export class OffsetIter implements Iterable<[Event, Range]> {
  inner: Parser;

  constructor(inner: Parser) {
    this.inner = inner;
  }

  /** Returns a reference to the internal reference definition tracker. */
  referenceDefinitions(): RefDefs {
    return this.inner.referenceDefinitions();
  }

  next(): [Event, Range] | undefined {
    const ev = this.inner.next();
    if (ev === undefined) return undefined;
    return [ev, { start: this.inner.lastStart, end: this.inner.lastEnd }];
  }

  [Symbol.iterator](): Iterator<[Event, Range]> {
    return {
      next: (): IteratorResult<[Event, Range]> => {
        const v = this.next();
        return v === undefined ? { done: true, value: undefined } : { done: false, value: v };
      },
    };
  }
}

// Data-free `Event` objects are shared because consumers never mutate them.
// The stream allocates text events and tags that include data.
const END_EVENTS = new Map<string, Event>();
const START_EVENTS = new Map<string, Event>();

/** The shared `End` event for a tag end (`key` names it with its fields). */
function endEvent(key: string, tag: TagEnd): Event {
  let e = END_EVENTS.get(key);
  if (e === undefined) {
    e = { kind: "End", tag };
    END_EVENTS.set(key, e);
  }
  return e;
}

/** The shared `Start` event for a fieldless tag. */
function startEvent(key: string, tag: Tag): Event {
  let e = START_EVENTS.get(key);
  if (e === undefined) {
    e = { kind: "Start", tag };
    START_EVENTS.set(key, e);
  }
  return e;
}

// Start events of tags without data, shared (events are read only)
const START_HTML_BLOCK: Event = { kind: "Start", tag: { kind: "HtmlBlock" } };
const START_PARAGRAPH: Event = { kind: "Start", tag: { kind: "Paragraph" } };
const START_EMPHASIS: Event = { kind: "Start", tag: { kind: "Emphasis" } };
const START_SUPERSCRIPT: Event = { kind: "Start", tag: { kind: "Superscript" } };
const START_SUBSCRIPT: Event = { kind: "Start", tag: { kind: "Subscript" } };
const START_STRONG: Event = { kind: "Start", tag: { kind: "Strong" } };
const START_STRIKETHROUGH: Event = { kind: "Start", tag: { kind: "Strikethrough" } };
const START_INDENT_CODE_BLOCK: Event = { kind: "Start", tag: { kind: "CodeBlock", codeKind: { kind: "Indented" } } };
const START_ITEM: Event = { kind: "Start", tag: { kind: "Item" } };
const START_TABLE_HEAD: Event = { kind: "Start", tag: { kind: "TableHead" } };
const START_TABLE_CELL: Event = { kind: "Start", tag: { kind: "TableCell" } };
const START_TABLE_ROW: Event = { kind: "Start", tag: { kind: "TableRow" } };
const START_DEFINITION_LIST: Event = { kind: "Start", tag: { kind: "DefinitionList" } };
const START_DEFINITION_LIST_TITLE: Event = { kind: "Start", tag: { kind: "DefinitionListTitle" } };
const START_DEFINITION_LIST_DEFINITION: Event = { kind: "Start", tag: { kind: "DefinitionListDefinition" } };
const SOFT_BREAK: Event = { kind: "SoftBreak" };
const HARD_BREAK: Event = { kind: "HardBreak" };
const RULE: Event = { kind: "Rule" };
const TASK_DONE: Event = { kind: "TaskListMarker", checked: true };
const TASK_OPEN: Event = { kind: "TaskListMarker", checked: false };

/** The `End` event of a container (`body_to_tag_end`). */
function bodyToEndEvent(body: ItemBody): Event {
  switch (body.t) {
    case "Paragraph":
    case "Emphasis":
    case "Superscript":
    case "Subscript":
    case "Strong":
    case "Strikethrough":
    case "Link":
    case "Image":
    case "HtmlBlock":
    case "TableHead":
    case "TableCell":
    case "TableRow":
    case "Table":
    case "FootnoteDefinition":
    case "DefinitionList":
    case "DefinitionListTitle":
    case "DefinitionListDefinition":
      return endEvent(body.t, { kind: body.t });
    case "Heading":
      return endEvent(`Heading${body.level}`, { kind: "Heading", level: body.level });
    case "IndentCodeBlock":
    case "FencedCodeBlock":
      return endEvent("CodeBlock", { kind: "CodeBlock" });
    case "BlockQuote":
      return endEvent(`BlockQuote${body.kind ?? ""}`, { kind: "BlockQuote", quoteKind: body.kind });
    case "List": {
      const c = body.listChar;
      const isOrdered = c === 0x2e /* . */ || c === 0x29; /* ) */
      return endEvent(isOrdered ? "List1" : "List0", { kind: "List", ordered: isOrdered });
    }
    case "ListItem":
      return endEvent("Item", { kind: "Item" });
    case "MetadataBlock":
      return endEvent(`MetadataBlock${body.kind}`, { kind: "MetadataBlock", metaKind: body.kind });
    default:
      throw new Error(`unexpected item body ${body.t}`);
  }
}

/** Reused text events for a streaming parser (`Parser.stream`). */
class Scratch {
  private readonly text: { kind: "Text"; text: string } = { kind: "Text", text: "" };
  private readonly code: { kind: "Code"; text: string } = { kind: "Code", text: "" };
  private readonly html: { kind: "Html"; text: string } = { kind: "Html", text: "" };
  private readonly inlineHtml: { kind: "InlineHtml"; text: string } = { kind: "InlineHtml", text: "" };

  constructor(readonly spansOnly: boolean) {}

  /** Returns the reused event for a text item, or `undefined` for other item kinds. */
  event(start: number, end: number, body: ItemBody, text: string, bytes: Uint8Array, allocs: Allocations): Event | undefined {
    switch (body.t) {
      case "Text":
        this.text.text = this.spansOnly ? "" : sliceUtf8(text, bytes, start, end);
        return this.text;
      case "SynthesizeText":
        this.text.text = allocs.takeCow(body.cow);
        return this.text;
      case "SynthesizeChar":
        this.text.text = body.ch;
        return this.text;
      case "Code":
        this.code.text = allocs.takeCow(body.cow);
        return this.code;
      case "Html":
        this.html.text = this.spansOnly ? "" : sliceUtf8(text, bytes, start, end);
        return this.html;
      case "InlineHtml":
        this.inlineHtml.text = this.spansOnly ? "" : sliceUtf8(text, bytes, start, end);
        return this.inlineHtml;
      case "OwnedInlineHtml":
        this.inlineHtml.text = allocs.takeCow(body.cow);
        return this.inlineHtml;
      default:
        return undefined;
    }
  }
}

function startTag(tag: Tag): Event {
  return { kind: "Start", tag };
}

function itemToEvent(start: number, end: number, body: ItemBody, text: string, bytes: Uint8Array, allocs: Allocations): Event {
  switch (body.t) {
    case "Text":
      return { kind: "Text", text: sliceUtf8(text, bytes, start, end) };
    case "Code":
      return { kind: "Code", text: allocs.takeCow(body.cow) };
    case "SynthesizeText":
      return { kind: "Text", text: allocs.takeCow(body.cow) };
    case "SynthesizeChar":
      return { kind: "Text", text: body.ch };
    case "HtmlBlock":
      return START_HTML_BLOCK;
    case "Html":
      return { kind: "Html", text: sliceUtf8(text, bytes, start, end) };
    case "InlineHtml":
      return { kind: "InlineHtml", text: sliceUtf8(text, bytes, start, end) };
    case "OwnedInlineHtml":
      return { kind: "InlineHtml", text: allocs.takeCow(body.cow) };
    case "SoftBreak":
      return SOFT_BREAK;
    case "HardBreak":
      return HARD_BREAK;
    case "FootnoteReference":
      return { kind: "FootnoteReference", label: allocs.takeCow(body.cow) };
    case "TaskListMarker":
      return body.checked ? TASK_DONE : TASK_OPEN;
    case "Rule":
      return RULE;
    case "Paragraph":
      return START_PARAGRAPH;
    case "Emphasis":
      return START_EMPHASIS;
    case "Superscript":
      return START_SUPERSCRIPT;
    case "Subscript":
      return START_SUBSCRIPT;
    case "Strong":
      return START_STRONG;
    case "Strikethrough":
      return START_STRIKETHROUGH;
    case "Link": {
      const [linkType, destUrl, title, id] = allocs.takeLink(body.link);
      return startTag({ kind: "Link", linkType, destUrl, title, id });
    }
    case "Image": {
      const [linkType, destUrl, title, id] = allocs.takeLink(body.link);
      return startTag({ kind: "Image", linkType, destUrl, title, id });
    }
    case "Heading": {
      if (body.heading !== undefined) {
        const { id, classes, attrs } = allocs.heading(body.heading);
        return startTag({
          kind: "Heading",
          level: body.level,
          id,
          classes: classes.slice(),
          attrs: attrs.map(([k, v]): [string, string | undefined] => [k, v]),
        });
      }
      return startTag({ kind: "Heading", level: body.level, id: undefined, classes: [], attrs: [] });
    }
    case "FencedCodeBlock":
      return startTag({ kind: "CodeBlock", codeKind: { kind: "Fenced", info: allocs.takeCow(body.cow) } });
    case "IndentCodeBlock":
      return START_INDENT_CODE_BLOCK;
    case "BlockQuote":
      return startEvent(`BlockQuote${body.kind ?? ""}`, { kind: "BlockQuote", quoteKind: body.kind });
    case "List": {
      const c = body.listChar;
      if (c === 0x2e || c === 0x29) {
        return startTag({ kind: "List", start: body.start });
      }
      return startTag({ kind: "List", start: undefined });
    }
    case "ListItem":
      return START_ITEM;
    case "TableHead":
      return START_TABLE_HEAD;
    case "TableCell":
      return START_TABLE_CELL;
    case "TableRow":
      return START_TABLE_ROW;
    case "Table":
      return startTag({ kind: "Table", alignments: allocs.takeAlignment(body.alignment) });
    case "FootnoteDefinition":
      return startTag({ kind: "FootnoteDefinition", label: allocs.takeCow(body.cow) });
    case "MetadataBlock":
      return startEvent(`MetadataBlock${body.kind}`, { kind: "MetadataBlock", metaKind: body.kind });
    case "Math":
      return body.display
        ? { kind: "DisplayMath", text: allocs.takeCow(body.cow) }
        : { kind: "InlineMath", text: allocs.takeCow(body.cow) };
    case "DefinitionList":
      return START_DEFINITION_LIST;
    case "DefinitionListTitle":
      return START_DEFINITION_LIST_TITLE;
    case "DefinitionListDefinition":
      return START_DEFINITION_LIST_DEFINITION;
    default:
      throw new Error(`unexpected item body ${body.t}`);
  }
}
