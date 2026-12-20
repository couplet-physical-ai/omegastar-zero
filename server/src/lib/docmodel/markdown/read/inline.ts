// The inline content of one textblock: marked text, atoms from directives, whitelisted HTML tags, images.
import { urlOkFor } from "../../attrs.ts";
import * as json from "../../json.ts";
import { Mark, Node } from "../../model.ts";
import { mergeText } from "../../norm.ts";
import { isMdMarker } from "../../render/marker.ts";
import { trim, utf8Len } from "../../rs.ts";
import { inlineText } from "../../text.ts";
import { asWritten, removedImage } from "../../urls.ts";
import type { Pre } from "../scan/mod.ts";
import { type Carrier, Dir } from "../syntax.ts";
import type { Budget } from "./budget.ts";
import * as nodes from "./nodes.ts";
import { tag } from "./tags.ts";

/**
 * Text collected in pieces and joined once (`String::push_str` in Rust). Pieces are joined in groups as they come,
 * so a block of a million tiny pieces never holds a million-entry array.
 */
export class TextBuf {
  private parts: string[] = [];
  private chunks: string[] | undefined = undefined;

  push(s: string): void {
    this.parts.push(s);
    if (this.parts.length >= 256) {
      (this.chunks ??= []).push(this.parts.join(""));
      this.parts.length = 0;
    }
  }

  /** Drops every piece. */
  clear(): void {
    this.parts.length = 0;
    this.chunks = undefined;
  }

  /** No piece was pushed. */
  isEmpty(): boolean {
    return this.parts.length === 0 && this.chunks === undefined;
  }

  /** The pieces joined. */
  join(): string {
    if (this.chunks === undefined) return this.parts.length === 1 ? (this.parts[0] as string) : this.parts.join("");
    if (this.parts.length > 0) this.chunks.push(this.parts.join(""));
    this.parts.length = 0;
    const all = this.chunks.join("");
    this.chunks = [all];
    return all;
  }
}

/** What a textblock becomes: a paragraph, a heading of a level, or a table cell. */
export type TextKind = { kind: "Para" } | { kind: "Heading"; level: number } | { kind: "Cell" };
export const TextKind = {
  Para: { kind: "Para" } as TextKind,
  Cell: { kind: "Cell" } as TextKind,
  Heading(level: number): TextKind {
    return { kind: "Heading", level };
  },
};

class Image {
  constructor(
    public src: string,
    public title: string,
    public alt: string[],
    public nested: number,
  ) {}
}

/** How math is set. */
export type MathMode = "Display" | "Inline";
export const MathMode = {
  Display: "Display",
  Inline: "Inline",
  from(b: boolean): MathMode {
    return b ? "Display" : "Inline";
  },
} as const;

export class Inline {
  private nodes: Node[] = [];
  private marks: Mark[] = [];
  private tags: Mark[] = [];
  private buf = new TextBuf();
  carrier: Carrier | undefined = undefined;
  private image: Image | undefined = undefined;
  /** Opened within the node budget: the finished textblock is kept even if its own content used the rest. */
  fresh: boolean;

  constructor(
    private readonly pre: Pre,
    private readonly budget: Budget,
    public kind: TextKind,
  ) {
    this.fresh = !budget.over();
  }

  private bufEmpty(): boolean {
    return this.buf.isEmpty();
  }

  text(s: string): void {
    if (this.image !== undefined) {
      this.image.alt.push(this.pre.restore(s));
      return;
    }
    if (this.nodes.length === 0 && this.bufEmpty() && this.carrier === undefined) {
      const rest = this.leadingCarrier(s);
      if (rest !== "") this.buf.push(rest);
      return;
    }
    if (s !== "") this.buf.push(s);
  }

  /** A block-id comment at the very start of the textblock; returns the text after it. */
  private leadingCarrier(s: string): string {
    const lead = this.pre.leading(s);
    if (lead === undefined) return s;
    const [i, rest] = lead;
    const it = this.pre.items[i];
    if (it === undefined || it.kind.kind !== "Carrier") return s;
    // shared with the sentinel table: a carrier is only read
    this.carrier = it.kind.carrier;
    let j = 0;
    while (j < rest.length && (rest.charCodeAt(j) === 0x20 || rest.charCodeAt(j) === 0x09)) j++;
    return rest.slice(j);
  }

  /** Nothing but a leading block-id comment so far. */
  isBlank(): boolean {
    return this.nodes.length === 0 && this.bufEmpty() && this.image === undefined;
  }

  /**
   * A line break after a leading block-id comment is not text. The writer puts text that could hold a tag on the next
   * line because `CommonMark` reads the rest of the comment-led line as raw HTML.
   */
  softBreak(): void {
    if (this.carrier === undefined || !this.isBlank()) this.text(" ");
  }

  hardBreak(): void {
    if (this.image !== undefined) {
      this.image.alt.push(" ");
      return;
    }
    this.flush();
    this.push(Node.element("hardBreak", {}, []));
  }

  code(s0: string): void {
    const s = this.pre.restore(s0);
    if (this.image !== undefined) {
      this.image.alt.push(s);
      return;
    }
    this.flush();
    const marks = this.marksNow();
    marks.push(Mark.new("code"));
    this.push(Node.text(s, marks));
  }

  math(s: string, display: MathMode): void {
    const latex = this.pre.restore(s);
    if (this.image !== undefined) {
      this.image.alt.push(latex);
      return;
    }
    this.flush();
    const n = Node.element(display === "Display" ? "__display" : "math", {}, []);
    json.set(n.attrs, "latex", latex);
    n.marks = this.marksNow();
    this.push(n);
  }

  html(s: string): void {
    if (this.image !== undefined) {
      this.image.alt.push(this.pre.restore(s));
      return;
    }
    if (isMdMarker(s)) return;
    this.flush();
    const t = tag(s);
    if (t?.kind === "Open") {
      this.tags.push(t.mark);
    } else if (t?.kind === "Close" && this.tags.some((m) => m.type === t.markKind)) {
      let i = this.tags.length - 1;
      while (i >= 0 && (this.tags[i] as Mark).type !== t.markKind) i--;
      if (i >= 0) this.tags.splice(i, 1);
    } else if (t?.kind === "Br") {
      this.push(Node.element("hardBreak", {}, []));
    } else {
      this.literal(s);
    }
  }

  openMark(mark: Mark): void {
    if (this.image === undefined) {
      this.flush();
      this.marks.push(mark);
    }
  }

  closeMark(): void {
    if (this.image === undefined) {
      this.flush();
      this.marks.pop();
    }
  }

  openImage(src: string, title: string): void {
    if (this.image !== undefined) {
      this.image.nested += 1;
      return;
    }
    this.flush();
    this.image = new Image(src, title, [], 0);
  }

  closeImage(): void {
    if (this.image !== undefined && this.image.nested > 0) this.image.nested -= 1;
    else this.finishImage();
  }

  private finishImage(): void {
    const img = this.image;
    if (img === undefined) return;
    this.image = undefined;
    const alt = img.alt.join("");
    const src = asWritten(this.pre.restore(img.src));
    const title = this.pre.restore(img.title);
    if (this.refusedImage(src, alt)) return;
    const block =
      (this.kind.kind === "Para" || this.kind.kind === "Cell") &&
      this.budget.attr(utf8Len(src) + utf8Len(title) + utf8Len(alt));
    const node = block ? imageNode(src, alt, title) : undefined;
    if (node !== undefined) this.push(node);
    else if (alt !== "") this.push(Node.text(alt, this.marksNow()));
  }

  /** A source the rule refuses (noted) leaves the alt text, else a placeholder; never the URL as text. */
  private refusedImage(src: string, alt: string): boolean {
    if (src === "" || urlOkFor("image", "src", src)) return false;
    this.budget.refuse("image", src);
    const text = trim(alt) === "" ? removedImage(src) : alt;
    this.push(Node.text(text, this.marksNow()));
    return true;
  }

  /** Adds an inline node; past the node budget it joins the plain text before it instead. */
  private push(n: Node): void {
    if (!this.budget.over()) {
      this.budget.spend(1);
      this.nodes.push(n);
      return;
    }
    const text = inlineText(n);
    const last = this.nodes[this.nodes.length - 1];
    if (last !== undefined && last.isText() && last.marks.length === 0) {
      last.text = (last.text ?? "") + text;
    } else if (text !== "") {
      this.nodes.push(Node.text(text, []));
    }
  }

  private marksNow(): Mark[] {
    const out: Mark[] = [];
    for (const m of this.marks) out.push(m.clone());
    for (const m of this.tags) out.push(m.clone());
    return out;
  }

  private literal(s0: string): void {
    const s = this.pre.restore(s0);
    this.push(Node.text(s, this.marksNow()));
  }

  private flush(): void {
    if (this.bufEmpty()) return;
    const buf = this.buf.join();
    this.buf.clear();
    if (!this.pre.mayHoldSentinel(buf)) {
      // `pieces` of text without a sentinel: the text itself
      if (buf !== "") this.push(Node.text(buf, this.marksNow()));
      return;
    }
    for (const piece of this.pre.pieces(buf)) {
      if (piece.kind === "Text") this.push(Node.text(piece.text, this.marksNow()));
      else this.item(piece.index);
    }
  }

  private item(i: number): void {
    const item = this.pre.items[i];
    if (item === undefined) return;
    const atom = item.kind.kind === "Inline" ? nodes.directive(item.kind.dir, []) : undefined;
    if (atom !== undefined) {
      atom.marks = this.marksNow();
      this.push(atom);
    } else {
      this.push(Node.text(item.source, this.marksNow()));
    }
  }

  /** The finished inline nodes (text not yet merged) and the leading block-id comment. */
  finish(): [Node[], Carrier | undefined] {
    this.finishImage();
    this.flush();
    return [mergeText(this.nodes), this.carrier];
  }
}

function imageNode(src: string, alt: string, title: string): Node | undefined {
  const attrs: [string, string][] = [
    ["src", src],
    ["alt", alt],
  ];
  if (title !== "") attrs.push(["caption", title]);
  const n = nodes.directive(new Dir("image", undefined, attrs), []);
  return n !== undefined && n.attrStr("src") !== undefined ? n : undefined;
}
