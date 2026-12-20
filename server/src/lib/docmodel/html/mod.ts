// Safe static HTML in and out, in the structure of the editor's `<DocStatic>` (one stylesheet styles both).
// `fromHtml` also reads the older `data-type` vocabulary and pastes from Google Docs, Word and Slack.
// (`DIFFERENCES.md` next to the Rust module lists where the server's HTML differs from the editor's.)
import { Node } from "../model.ts";
import type { Doc } from "../model.ts";
import { repair } from "../repair.ts";
import { ReadNotes } from "../urls.ts";
import { parse } from "./dom.ts";
import { read } from "./read/mod.ts";
import { render } from "./write/mod.ts";

/** Maps an id or URL to a string; returning `undefined` keeps the fallback. */
export type Resolve = (s: string) => string | undefined;
/** Maps an entity link `(kind, id)` to a URL. */
export type ResolveEntity = (kind: string, id: string) => string | undefined;

/** Content width of the page: the root's `os-doc--<width>` class (as the editor's `widthClass`). */
export type Width = "narrow" | "wide" | "full";
export const Width = {
  Narrow: "narrow",
  Wide: "wide",
  Full: "full",
  default(): Width {
    return "narrow";
  },
  asStr(w: Width): string {
    return w;
  },
  /** `"narrow" | "wide" | "full"`, as the page's stored width (`FromStr`): throws `Error` with Rust's message. */
  fromStr(s: string): Width {
    if (s === "narrow" || s === "wide" || s === "full") return s;
    throw new Error(`width must be narrow, wide or full, not ${debugStr(s)}`);
  },
} as const;

/** Rust's `{:?}` of a `&str`. */
function debugStr(s: string): string {
  const out: string[] = ['"'];
  for (const c of s) {
    switch (c) {
      case "\t":
        out.push("\\t");
        break;
      case "\r":
        out.push("\\r");
        break;
      case "\n":
        out.push("\\n");
        break;
      case "\\":
        out.push("\\\\");
        break;
      case '"':
        out.push('\\"');
        break;
      case "\0":
        out.push("\\0");
        break;
      default:
        out.push(NOT_PRINTABLE.test(c) ? `\\u{${(c.codePointAt(0) as number).toString(16)}}` : c);
    }
  }
  out.push('"');
  return out.join("");
}

/** Chars `char::escape_debug` writes as `\u{…}`: not printable (controls, format, unassigned, private use,
 * separators other than the space) or grapheme-extending. */
const NOT_PRINTABLE = /^(?:[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Grapheme_Extend}]|(?! )\p{Zs})$/u;

/** Options for `toHtml`; the default is a narrow fragment with relative links. */
export interface HtmlOpts {
  /** Also emit `id="b-<blockId>"` on every non-heading block (headings always get `id="h-<blockId>"`). */
  anchors: boolean;
  /** A whole `<!doctype html>` page with the neutral print stylesheet (the `pdf-html` export); expands render open. */
  standalone: boolean;
  /** The standalone page's `<title>`. */
  title?: string | undefined;
  /** The root's `os-doc--narrow|wide|full` class and the standalone sheet's column width. */
  width: Width;
  /**
   * Absolute origin, e.g. `https://omz.example.com`, for `pageLink` (`{base}/d/{pageId}`) and a link's `/…`
   * path; never guessed (default: relative), so HTML leaving the app (zip/print export, email) must pass one.
   */
  baseUrl?: string | undefined;
  /** Attachment URL template with `{id}` (default `/api/v1/docs/attachments/{id}/content`). */
  attachmentUrl?: string | undefined;
  /** Page id → title for `pageLink` and `include` (default text "Linked page" / "Excerpt"). */
  pageTitle?: Resolve | undefined;
  /**
   * An external https image URL maps to a Docs URL that serves it.
   * Without a proxy, or if it returns the same URL, the image is a pending box linking to the original.
   * Pages never load third-party images.
   */
  imageProxy?: Resolve | undefined;
  /** Entity link `(kind, id)` → URL (default: the editor's `#e-<kind>-<id>` fragment). */
  entityUrl?: ResolveEntity | undefined;
}
export const HtmlOpts = {
  default(): HtmlOpts {
    return { anchors: false, standalone: false, width: "narrow" };
  },
};

/**
 * Parses untrusted HTML into a valid document.
 * Scripts, styles, embedded objects, svg, form controls and comments are dropped, and unknown elements are unwrapped.
 * The lossy cases are pinned in `tests/html.test.ts`.
 * The only failure is a `SchemaError` with code `too_large` and limit `MAX_HTML_ELEMENTS` for HTML that needs more
 * elements than that.
 */
export function fromHtml(html: string): Doc {
  return fromHtmlNoted(html)[0];
}

/** `fromHtml` plus what the read refused (`ReadNotes`). A refused URL leaves its text, alt or title. */
export function fromHtmlNoted(html: string): [Doc, ReadNotes] {
  const [raw, notes] = parseRawNoted(html);
  return [repair(raw), notes];
}

/** The unrepaired tree (ids as written), for callers that settle ids themselves before `repair`. */
export function parseRaw(html: string): Node {
  return parseRawNoted(html)[0];
}

/** `parseRaw` plus the read's `ReadNotes`. */
export function parseRawNoted(html: string): [Node, ReadNotes] {
  const [blocks, refusedUrls] = read(parse(html));
  return [Node.element("doc", {}, blocks), new ReadNotes(refusedUrls)];
}

/**
 * Safe static HTML: everything escaped, URLs re-checked by the schema's rule (`urlAllowed`); never a script, iframe
 * or event handler. Relative link hrefs stay relative without `baseUrl` (see `HtmlOpts.baseUrl`).
 */
export function toHtml(doc: Doc, opts: HtmlOpts): string {
  return render(doc, opts);
}
