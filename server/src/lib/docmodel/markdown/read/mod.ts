// Parse Markdown events into a node tree with a frame stack. Deep containers are flattened.
// Content past the budget becomes text.
import { urlOkFor } from "../../attrs.ts";
import {
  type Alignment,
  type BlockQuoteKind,
  type Event,
  type LinkType,
  Parser,
  type Range,
  type Tag,
  type TagEnd,
} from "../../cmark/mod.ts";
import * as json from "../../json.ts";
import { Mark, Node } from "../../model.ts";
import { utf8Len } from "../../rs.ts";
import { asWritten } from "../../urls.ts";
import { type Pre, options, prepare } from "../scan/mod.ts";
import type { Carrier, Dir } from "../syntax.ts";
import { Budget, Spill, capText, textBudget } from "./budget.ts";
import * as frames from "./frames.ts";
import { Inline, MathMode, TextBuf, TextKind } from "./inline.ts";

export { fit } from "./budget.ts";
export { aliasOut, hidden, labelAttr } from "./nodes.ts";

/** Parses markdown into an unrepaired `doc` node. */
export function parse(md: string): Node {
  return run(md, false)[0];
}

/** `parse`, plus the `ReadNotes` entries of the URLs the read refused. */
export function parseNoted(md: string): [Node, string[]] {
  const [root, , refused] = run(md, false);
  return [root, refused];
}

/**
 * Returns the parsed document and UTF-8 byte ranges for top-level blocks in `md`.
 * Ranges are `undefined` if the pre-pass changes the input or the node budget runs out.
 */
export function parseSpans(md: string): [Node, Range[] | undefined] {
  const [root, spans] = run(md, true);
  return [root, spans];
}

type Spans = Range[] | undefined;

/** The read; `wantSpans` false skips collecting the block spans (`undefined` then). */
function run(md: string, wantSpans: boolean): [Node, Spans, string[]] {
  const pre = prepare(md);
  const budget = new Budget();
  const b = new Builder(pre, budget);
  if (!wantSpans) b.spans = undefined;
  // Read parser events and their source ranges with `next()`, without allocating a tuple per event.
  const parser = Parser.newExt(pre.text, options());
  parser.stream(false);
  for (;;) {
    const ev = parser.next();
    if (ev === undefined) break;
    const start = parser.lastStart;
    const end = parser.lastEnd;
    b.at = ev.kind === "Start" ? start : end;
    b.event(ev, start, end);
  }
  const [root, spans] = frames.finish(b);
  capText(root, { value: textBudget() });
  let mapped: Spans;
  if (spans !== undefined) {
    mapped = [];
    for (const r of spans) {
      const start = pre.original(r.start);
      const end = start === undefined ? undefined : pre.original(r.end);
      if (start === undefined || end === undefined) {
        mapped = undefined;
        break;
      }
      mapped.push({ start, end });
    }
  }
  return [root, mapped, budget.takeRefused()];
}

export type FrameKind =
  | { kind: "Root" }
  | { kind: "Quote"; quoteKind: BlockQuoteKind | undefined }
  /** `List(Option<u64>)`: the start number of an ordered list. */
  | { kind: "List"; start: number | undefined }
  | { kind: "Item" }
  | { kind: "Dir"; dir: Dir }
  | { kind: "Table"; aligns: Alignment[] }
  /** `Row(bool)`: true for the head row. */
  | { kind: "Row"; head: boolean };

/** Whether a frame builds a node or splices its children into the parent. */
export type Nesting = "Flat" | "Nested";
export const Nesting = {
  Flat: "Flat",
  Nested: "Nested",
  from(b: boolean): Nesting {
    return b ? "Flat" : "Nested";
  },
} as const;

export class Frame {
  blocks: Node[] = [];
  /** A block-id comment waiting for the next block. */
  pending: Carrier | undefined = undefined;
  task: boolean | undefined = undefined;
  /** A list item's own id, from the comment on its first line. */
  lead: string | undefined = undefined;
  /** Too deep: children are spliced into the parent instead of building a node. */
  flat: boolean;

  constructor(
    public kind: FrameKind,
    public depth: number,
    flat: Nesting,
  ) {
    this.flat = flat === "Flat";
  }
}

/** A task item's state. */
type TaskState = "Done" | "Open";

export class Builder {
  frames: Frame[] = [new Frame({ kind: "Root" }, 1, "Nested")];
  inline: Inline | undefined = undefined;
  implicit = false;
  nbsp = false;
  /** An open code block: its info string and text parts. */
  code: [string | undefined, TextBuf] | undefined = undefined;
  /** An open HTML block's text parts. */
  html: TextBuf | undefined = undefined;
  /** The buffer `html` reuses for every HTML block. */
  private readonly htmlBuf = new TextBuf();
  /** The text of blocks past the node budget, one paragraph at the end. */
  overflow = new Spill();
  /** Where the current event starts (an opening tag) or ends; top-level blocks span from the previous one's end. */
  at = 0;
  rootFrom = 0;
  spans: Range[] | undefined = [];

  constructor(
    readonly pre: Pre,
    readonly budget: Budget,
  ) {}

  /** One event and its source range `start..end`. */
  event(ev: Event, start: number, end: number): void {
    switch (ev.kind) {
      case "Start":
        this.start(ev.tag);
        return;
      case "End":
        this.end(ev.tag);
        return;
      case "Text":
        this.text(ev.text, start, end);
        return;
      case "Code":
        this.inlineMut().code(ev.text);
        return;
      case "InlineMath":
        this.inlineMut().math(ev.text, MathMode.Inline);
        return;
      case "DisplayMath":
        this.inlineMut().math(ev.text, MathMode.Display);
        return;
      case "Html":
      case "InlineHtml":
        this.htmlText(ev.text);
        return;
      case "SoftBreak":
        this.inlineMut().softBreak();
        return;
      case "HardBreak":
        this.inlineMut().hardBreak();
        return;
      case "Rule":
        frames.addLeaf(this, Node.element("horizontalRule", {}, []));
        return;
      case "TaskListMarker":
        this.task(ev.checked ? "Done" : "Open");
        return;
      case "FootnoteReference":
        return;
    }
  }

  private start(tag: Tag): void {
    switch (tag.kind) {
      case "Paragraph":
        this.openText(TextKind.Para);
        return;
      case "Heading":
        this.openText(TextKind.Heading(tag.level));
        return;
      case "BlockQuote":
        frames.push(this, { kind: "Quote", quoteKind: tag.quoteKind });
        return;
      case "CodeBlock":
        frames.openCode(this, tag.codeKind);
        return;
      case "HtmlBlock":
        frames.closeImplicit(this);
        this.htmlBuf.clear();
        this.html = this.htmlBuf;
        return;
      case "List":
        frames.push(this, { kind: "List", start: tag.start });
        return;
      case "Item":
        frames.push(this, { kind: "Item" });
        return;
      case "Table":
        frames.push(this, { kind: "Table", aligns: tag.alignments });
        return;
      case "TableHead":
        frames.push(this, { kind: "Row", head: true });
        return;
      case "TableRow":
        frames.push(this, { kind: "Row", head: false });
        return;
      case "TableCell":
        this.openText(TextKind.Cell);
        return;
      case "Link":
        this.link(tag.linkType, tag.destUrl);
        return;
      case "Image":
        this.inlineMut().openImage(tag.destUrl, tag.title);
        return;
      case "Emphasis":
        this.inlineMut().openMark(Mark.new("italic"));
        return;
      case "Strong":
        this.inlineMut().openMark(Mark.new("bold"));
        return;
      case "Strikethrough":
        this.inlineMut().openMark(Mark.new("strike"));
        return;
      default:
        return;
    }
  }

  private end(tag: TagEnd): void {
    switch (tag.kind) {
      case "Paragraph":
      case "Heading":
      case "TableCell":
        frames.closeText(this);
        return;
      case "CodeBlock":
        frames.closeCode(this);
        return;
      case "HtmlBlock":
        frames.closeHtml(this);
        return;
      case "BlockQuote":
      case "List":
      case "Item":
      case "Table":
      case "TableHead":
      case "TableRow":
        frames.popContainer(this);
        return;
      case "Emphasis":
      case "Strong":
      case "Strikethrough":
      case "Link":
        this.inlineMut().closeMark();
        return;
      case "Image":
        this.inlineMut().closeImage();
        return;
      default:
        return;
    }
  }

  private text(t: string, start: number, end: number): void {
    if (this.code !== undefined) {
      this.code[1].push(t);
    } else if (this.html !== undefined) {
      this.html.push(t);
    } else {
      const blank = this.inline === undefined || this.inline.isBlank();
      this.inlineMut().text(t);
      if (blank) this.nbsp = this.pre.sliceIs(start, end, "&nbsp;");
    }
  }

  private htmlText(t: string): void {
    if (this.html !== undefined) this.html.push(t);
    else this.inlineMut().html(t);
  }

  inlineMut(): Inline {
    if (this.inline === undefined) {
      this.implicit = true;
      this.nbsp = false;
      this.inline = new Inline(this.pre, this.budget, TextKind.Para);
    }
    return this.inline;
  }

  /**
   * A link mark; refused by the URL rule (noted) or past the attribute budget the mark has no `href` and repair
   * drops it (the text stays).
   */
  private link(kind: LinkType, dest: string): void {
    let href = this.pre.restore(dest);
    if (kind.kind === "Email" && !href.startsWith("mailto:")) href = `mailto:${href}`;
    href = asWritten(href);
    const ok = urlOkFor("link", "href", href);
    if (!ok && href !== "") this.budget.refuse("link", href);
    const mark = Mark.new("link");
    if (ok && this.budget.attr(utf8Len(href))) json.set(mark.attrs, "href", href);
    this.inlineMut().openMark(mark);
  }

  private task(checked: TaskState): void {
    const f = this.frames[this.frames.length - 1];
    if (f !== undefined && f.kind.kind === "Item") f.task = checked === "Done";
  }

  openText(kind: TextKind): void {
    frames.closeImplicit(this);
    this.nbsp = false;
    this.implicit = false;
    this.inline = new Inline(this.pre, this.budget, kind);
  }
}
