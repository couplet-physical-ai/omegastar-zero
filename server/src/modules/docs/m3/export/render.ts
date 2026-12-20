/**
 * One page as an export file: markdown with a `# title` line, or docmodel's standalone HTML page.
 * The `print` kind adds print rules. A page cut at the read budget ends with a visible marker, never passing as whole.
 */

import { type Doc, HtmlOpts, type Json, type Width, toHtml, toMarkdownWith } from "../../../../lib/docmodel/index.ts";
import { storedDoc } from "../../diff.ts";

const CUT_TEXT = "The rest of the page is in Docs; open the page to read it.";
const CUT_LEAD = "This export stops at the page limits.";
const MAX_SLUG_CHARS = 60;

const EXPORT_CSS =
  "<style>.os-export-title{max-width:760px;margin:40px auto 0;padding:0 24px;font-size:2.2em;line-height:1.2;" +
  "font-weight:600}.export-cut{margin-top:2em;padding-top:1em;color:#5f5f5f}</style>";

const PRINT_CSS =
  "<style>@page{margin:18mm 16mm}@media print{body{font-size:11pt}.os-export-title{margin-top:0;padding:0}" +
  "h1,h2,h3,h4,h5,h6{break-after:avoid;page-break-after:avoid;break-inside:avoid}" +
  "table,pre,.os-code,figure,img,blockquote,.os-panel{break-inside:avoid;page-break-inside:avoid}" +
  "thead{display:table-header-group}tr{break-inside:avoid}a{text-decoration:none}}</style>";

/** How each page is written: `zip` is the page and its visible descendants as markdown files in a `.zip`. */
export type Format = "markdown" | "html" | "print" | "zip";
export const Format = {
  Markdown: "markdown",
  Html: "html",
  /** Standalone print-ready HTML; the client prints it to PDF */
  Print: "print",
  Zip: "zip",
  /** The serde variants, in declaration order. */
  VARIANTS: ["markdown", "html", "print", "zip"] as readonly Format[],
  default(): Format {
    return "markdown";
  },
} as const;

/** What one page file is written as. */
export type Page = "Markdown" | "Html" | "Print";
export const Page = {
  Markdown: "Markdown",
  Html: "Html",
  Print: "Print",
  ext(kind: Page): string {
    switch (kind) {
      case "Markdown":
        return "md";
      case "Html":
        return "html";
      case "Print":
        return "print.html";
    }
  },
  contentType(kind: Page): string {
    switch (kind) {
      case "Markdown":
        return "text/markdown; charset=utf-8";
      case "Html":
      case "Print":
        return "text/html; charset=utf-8";
    }
  },
} as const;

/** A page's stored, derived content as read for an export. */
export class Source {
  constructor(
    readonly id: string,
    readonly title: string,
    readonly width: Width,
    readonly doc: Doc,
    readonly cut: boolean,
  ) {}

  /** Rust `Source::new(id, title, width, content, damage)`. */
  static new(id: string, title: string, width: string, content: Json, damage: unknown): Source {
    const cut =
      damage !== null && typeof damage === "object" && !Array.isArray(damage)
        ? typeof (damage as Record<string, unknown>)["cut"] === "string"
        : false;
    return new Source(id, title, widthOf(width), storedDoc(content), cut);
  }
}

/** A stored `width` column as the page width (anything unknown is narrow). */
export function widthOf(width: string): Width {
  switch (width) {
    case "wide":
      return "wide";
    case "full":
      return "full";
    default:
      return "narrow";
  }
}

/** The file text of one page; `titles` holds the titles of the linked pages the reader can view. */
export function page(kind: Page, src: Source, titles: Record<string, unknown>): string {
  const title = (id: string): string | undefined => {
    const found = Object.hasOwn(titles, id) ? titles[id] : undefined;
    return typeof found === "string" ? found : undefined;
  };
  switch (kind) {
    case "Markdown": {
      const body = toMarkdownWith(src.doc, { blockIds: false, pageTitle: title });
      let out = `# ${oneLine(src.title)}\n\n${body.trimEnd()}\n`;
      if (src.cut) {
        out += "\n> **";
        out += CUT_LEAD;
        out += "** ";
        out += CUT_TEXT;
        out += "\n";
      }
      return out;
    }
    case "Html":
    case "Print": {
      const opts: HtmlOpts = {
        ...HtmlOpts.default(),
        standalone: true,
        title: oneLine(src.title),
        width: src.width,
        pageTitle: title,
      };
      let out = toHtml(src.doc, opts);
      const css = kind === "Print" ? `${EXPORT_CSS}${PRINT_CSS}` : EXPORT_CSS;
      out = insert(out, { kind: "BeforeFirst", mark: "</head>" }, css);
      const heading = `<h1 class="os-export-title">${escape(oneLine(src.title))}</h1>`;
      out = insert(out, { kind: "AfterFirst", mark: "<body>" }, heading);
      if (src.cut) {
        const marker = `<p class="export-cut"><strong>${CUT_LEAD}</strong> ${CUT_TEXT}</p>`;
        out = insert(out, { kind: "BeforeLast", mark: "</body>" }, marker);
      }
      return out;
    }
  }
}

/** Where a splice goes in docmodel's markup (its `<head>` holds only escaped text). */
type Splice =
  | { kind: "BeforeFirst"; mark: string }
  | { kind: "BeforeLast"; mark: string }
  | { kind: "AfterFirst"; mark: string };

function insert(out: string, at: Splice, what: string): string {
  let found: number;
  switch (at.kind) {
    case "BeforeFirst":
      found = out.indexOf(at.mark);
      break;
    case "BeforeLast":
      found = out.lastIndexOf(at.mark);
      break;
    case "AfterFirst": {
      const i = out.indexOf(at.mark);
      found = i < 0 ? -1 : i + at.mark.length;
      break;
    }
  }
  if (found < 0) {
    return out;
  }
  return out.slice(0, found) + what + out.slice(found);
}

export function escape(text: string): string {
  let out = "";
  for (const ch of text) {
    switch (ch) {
      case "&":
        out += "&amp;";
        break;
      case "<":
        out += "&lt;";
        break;
      case ">":
        out += "&gt;";
        break;
      case '"':
        out += "&quot;";
        break;
      case "'":
        out += "&#39;";
        break;
      default:
        out += ch;
    }
  }
  return out;
}

export function oneLine(text: string): string {
  const trimmed = text.replace(/\p{Cc}/gu, " ").trim();
  return trimmed === "" ? "Untitled" : trimmed;
}

const ALPHANUMERIC = /^[\p{Alphabetic}\p{N}]$/u;

/** A file name stem: lower-case letters and digits of any script, `-` between words, at most 60 characters. */
export function slug(title: string): string {
  let out = "";
  let chars = 0;
  outer: for (const original of title) {
    // char::to_lowercase, one char at a time (no context-dependent final sigma)
    for (const ch of original.toLowerCase()) {
      if (chars >= MAX_SLUG_CHARS) {
        break outer;
      }
      if (ALPHANUMERIC.test(ch)) {
        out += ch;
        chars += 1;
      } else if (out !== "" && !out.endsWith("-")) {
        out += "-";
        chars += 1;
      }
    }
  }
  const trimmed = out.replace(/-+$/u, "");
  return trimmed === "" ? "page" : trimmed;
}
