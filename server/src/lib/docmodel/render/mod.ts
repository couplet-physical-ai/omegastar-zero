// Display renderings of a Yjs page: HTML, Markdown and text from `readFull`'s document.
// Renderings include markers for elements from newer schemas and for the page budget cut.
// Public `Doc`, `validate` and schema values never contain those markers.
import type * as Y from "yjs";
import { type HtmlOpts, toHtml } from "../html/mod.ts";
import { type MarkdownOpts, toMarkdownWith } from "../markdown/mod.ts";
import { Doc } from "../model.ts";
import { toText } from "../text.ts";
import type { Damage } from "../yjs/damage.ts";
import { readMarked } from "../yjs/mod.ts";
import { Standins } from "./standin.ts";

export * as marker from "./marker.ts";
export {
  CUT,
  CUT_LABEL,
  MD_CUT,
  MD_UNKNOWN,
  TEXT_CUT,
  UNKNOWN,
  UNKNOWN_INLINE,
  UNKNOWN_LABEL,
  isBlock,
  isInline,
  isMdMarker,
  mdBlock,
} from "./marker.ts";
export { ReadKind, Standins } from "./standin.ts";

/** One render read of a page: write it in any format. `damage` is `readFull`'s report (`cut` when it stopped). */
export class PageRender {
  constructor(
    /** Crate-private in Rust. */
    readonly doc: Doc,
    public damage: Damage,
  ) {}

  /** `toHtml` with `div.os-unknown` / `span.os-unknown` placeholders and a `div.os-cut` where the read stopped. */
  html(opts: HtmlOpts): string {
    return toHtml(this.doc, opts);
  }

  /** `toMarkdownWith` with `<!-- os-unknown -->` and `<!-- os-cut: … -->` comment markers. */
  markdown(opts: MarkdownOpts): string {
    return toMarkdownWith(this.doc, opts);
  }

  /** `toText`: nothing for unknown elements, one `[os-cut: …]` line where the read stopped. */
  text(): string {
    return toText(this.doc);
  }

  /** True when the page budget stopped the read (`damage.cut`). */
  wasCut(): boolean {
    return this.damage.cut !== undefined;
  }
}

/** Reads the page once for display (same limits and damage as `readFull`). */
export function renderPage(frag: Y.XmlFragment): PageRender {
  const [root, damage] = readMarked(frag, Standins.fresh());
  return new PageRender(new Doc(root), damage);
}

/** The page as static HTML with its markers (`renderPage(..).html(opts)`). */
export function renderHtml(frag: Y.XmlFragment, opts: HtmlOpts): string {
  return renderPage(frag).html(opts);
}

/** The page as markdown with its markers (`renderPage(..).markdown(opts)`). */
export function renderMarkdown(frag: Y.XmlFragment, opts: MarkdownOpts): string {
  return renderPage(frag).markdown(opts);
}

/** The page as plain text with the cut line (`renderPage(..).text()`). */
export function renderText(frag: Y.XmlFragment): string {
  return renderPage(frag).text();
}
