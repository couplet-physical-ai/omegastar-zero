// The markers of a render read and their fixed text in each format (shared by the HTML, markdown and text writers).
import { trim } from "../rs.ts";

/** An element of a node type this schema does not know, among blocks. */
export const UNKNOWN = "#unknown";
/** The same inside a textblock. */
export const UNKNOWN_INLINE = "#unknown-inline";
/** Where the page budget stopped the read. */
export const CUT = "#cut";

/** The placeholder text of an unknown element (the editor's `<DocStatic>`). */
export const UNKNOWN_LABEL = "Content this version cannot show";
/** What the cut marker says in HTML. */
export const CUT_LABEL = "The page continues beyond the server's read limits";
/** Markdown for an unknown element, block or inline. */
export const MD_UNKNOWN = "<!-- os-unknown -->";
/** Markdown for the cut, on its own line. */
export const MD_CUT = "<!-- os-cut: the page continues beyond the server's read limits -->";
/** Plain text for the cut, on its own line (unknown elements write no text). */
export const TEXT_CUT = "[os-cut: the page continues beyond the server's read limits]";

/** A block-level marker kind. */
export function isBlock(kind: string): boolean {
  return kind === UNKNOWN || kind === CUT;
}

/** The inline marker kind. */
export function isInline(kind: string): boolean {
  return kind === UNKNOWN_INLINE;
}

/** The markdown line of a block marker. */
export function mdBlock(kind: string): string | undefined {
  switch (kind) {
    case UNKNOWN:
      return MD_UNKNOWN;
    case CUT:
      return MD_CUT;
    default:
      return undefined;
  }
}

/** True for markdown that is exactly one marker comment (`fromMarkdown` skips it). */
export function isMdMarker(s: string): boolean {
  const t = trim(s);
  return t === MD_UNKNOWN || t === MD_CUT;
}
