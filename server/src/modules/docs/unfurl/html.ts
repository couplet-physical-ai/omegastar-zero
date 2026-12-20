/**
 * What a preview reads from a page's head: `<title>`, the description and Open Graph `<meta>` tags. parse5 (the HTML
 * standard's parser) builds the head; nothing is executed, nothing else is kept.
 */

import { type DefaultTreeAdapterMap, type DefaultTreeAdapterTypes, type TreeAdapter, defaultTreeAdapter, parse } from "parse5";

/** Characters kept of a title, a site name and a summary. */
export const TITLE_CHARS = 200;
export const SUMMARY_CHARS = 300;

/** Characters kept of a declared image, icon or canonical URL. */
export const URL_CHARS = 2048;
const IMAGE_KEYS = [
  "og:image:secure_url",
  "og:image",
  "og:image:url",
  "twitter:image",
  "twitter:image:src",
] as const;

/** A `<link rel="… icon …">`. */
export interface Icon {
  /** The rel tokens, lower-cased */
  rel: string[];
  href: string;
  sizes: string;
  /** The declared type, lower-cased */
  kind: string;
}

/** The fields a preview takes from a head. */
export interface Head {
  title: string | null;
  description: string | null;
  site_name: string | null;
  og_type: string | null;
  canonical: string | null;
  /** The declared preview image, not yet resolved or checked */
  image: string | null;
  image_width: string | null;
  image_height: string | null;
  /** Icons in document order */
  icons: Icon[];
}

export const Head = {
  /** `Head::default()`. */
  default(): Head {
    return {
      title: null,
      description: null,
      site_name: null,
      og_type: null,
      canonical: null,
      image: null,
      image_width: null,
      image_height: null,
      icons: [],
    };
  },
};

// Whitespace uses JavaScript `\s`, which excludes U+0085 and includes U+FEFF. Controls use Unicode category Cc.
// ASCII case folding maps A-Z only.

const CONTROL = /^\p{Cc}$/u;
const WHITE_SPACE = /\s/;
// `String::from_utf8_lossy`: maximal-subpart replacement. A leading BOM is dropped, as a browser drops it: the parser
// would read it as body text and leave the head empty.
const decoder = new TextDecoder("utf-8");

/** `char::is_control` for one code point. */
export function isControl(c: string): boolean {
  return CONTROL.test(c);
}

/** `str::to_ascii_lowercase`. */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** `str::parse::<u32>()`: an optional `+`, then decimal digits, at most `u32::MAX`. */
export function parseU32(s: string): number | null {
  const digits = s.startsWith("+") ? s.slice(1) : s;
  if (!/^[0-9]+$/.test(digits)) return null;
  const n = Number.parseInt(digits, 10);
  return n <= 0xffff_ffff ? n : null;
}

/** True when the bytes from `from` on hold `</head>` or `<body` (any case): the head is over. */
export function headEnded(body: Uint8Array, from: number): boolean {
  // Latin-1 keeps one character per byte, so the ASCII match is exact.
  const tail = Buffer.from(body.buffer, body.byteOffset, body.length).toString("latin1", Math.min(from, body.length));
  return /<\/head|<body/i.test(tail);
}

type Element = DefaultTreeAdapterTypes.Element;
type ChildNode = DefaultTreeAdapterTypes.ChildNode;

// Thrown by the tree adapter once the parser opens `<body>` (written or implied): nothing after it enters the head,
// so the rest of the page is never built.
const HEAD_DONE = new Error("head done");

function child(nodes: ChildNode[] | undefined, tag: string): Element | undefined {
  return nodes?.find((n): n is Element => defaultTreeAdapter.isElementNode(n) && n.tagName === tag);
}

// The `<head>` element of `text` as the HTML standard builds it.
function headElement(text: string): Element | undefined {
  let document: DefaultTreeAdapterTypes.Document | undefined;
  const treeAdapter: TreeAdapter<DefaultTreeAdapterMap> = {
    ...defaultTreeAdapter,
    createDocument() {
      document = defaultTreeAdapter.createDocument();
      return document;
    },
    createElement(tagName, namespaceURI, attrs) {
      if (tagName === "body") throw HEAD_DONE;
      return defaultTreeAdapter.createElement(tagName, namespaceURI, attrs);
    },
  };
  try {
    parse(text, { treeAdapter });
  } catch (error) {
    if (error !== HEAD_DONE) throw error;
  }
  return child(child(document?.childNodes, "html")?.childNodes, "head");
}

/** The head fields of `body` (read as UTF-8, invalid bytes replaced). */
export function head(body: Uint8Array): Head {
  const metas = new Map<string, string>();
  let title: string | null = null;
  let canonical: string | null = null;
  const icons: Icon[] = [];
  for (const node of headElement(decoder.decode(body))?.childNodes ?? []) {
    if (!defaultTreeAdapter.isElementNode(node)) continue;
    const attrs = new Map(node.attrs.map((a) => [a.name, a.value]));
    if (node.tagName === "meta") {
      const key = attrs.get("property") ?? attrs.get("name");
      const content = attrs.get("content");
      if (key !== undefined && content !== undefined) {
        const lowered = asciiLower(key);
        if (!metas.has(lowered)) metas.set(lowered, content);
      }
    } else if (node.tagName === "link") {
      const relAttr = attrs.get("rel");
      const rel = relAttr === undefined ? "" : asciiLower(relAttr);
      if (rel === "canonical" && canonical === null) {
        canonical = attrs.get("href") ?? null;
      }
      const found = icon(rel, attrs);
      if (found !== null) icons.push(found);
    } else if (node.tagName === "title" && title === null) {
      title = node.childNodes.map((n) => (defaultTreeAdapter.isTextNode(n) ? n.value : "")).join("");
    }
  }
  const pick = (keys: readonly string[], chars: number): string | null => {
    for (const key of keys) {
      const value = metas.get(key);
      if (value !== undefined) {
        const clipped = clip(value, chars);
        return clipped === "" ? null : clipped;
      }
    }
    return null;
  };
  const titleTag = (): string | null => {
    if (title === null) return null;
    const t = clip(title, TITLE_CHARS);
    return t === "" ? null : t;
  };
  return {
    title: pick(["og:title", "twitter:title"], TITLE_CHARS) ?? titleTag(),
    description: pick(["og:description", "description", "twitter:description"], SUMMARY_CHARS),
    site_name: pick(["og:site_name"], TITLE_CHARS),
    og_type: pick(["og:type"], TITLE_CHARS),
    canonical: pick(["og:url"], URL_CHARS) ?? canonical,
    image: pick(IMAGE_KEYS, URL_CHARS),
    image_width: pick(["og:image:width"], 16),
    image_height: pick(["og:image:height"], 16),
    icons,
  };
}

// An icon link: a rel naming `icon` (`icon`, `shortcut icon`, `apple-touch-icon…`) and an href.
function icon(rel: string, attrs: Map<string, string>): Icon | null {
  const tokens = rel.split(/\s+/).filter((t) => t !== "");
  if (!tokens.some((t) => t === "icon" || t.startsWith("apple-touch-icon"))) {
    return null;
  }
  const rawHref = attrs.get("href");
  if (rawHref === undefined) return null;
  const href = clip(rawHref, URL_CHARS);
  if (href === "") return null;
  const attr = (name: string): string => {
    const v = attrs.get(name);
    return v === undefined ? "" : asciiLower(v);
  };
  return { rel: tokens, href, sizes: attr("sizes"), kind: attr("type") };
}

/** `s` on one line (whitespace runs become one space, control characters dropped), at most `chars` characters. */
export function clip(s: string, chars: number): string {
  // Read only through the cutoff. A page's full text can be megabytes, which would stall the event loop.
  const kept: string[] = [];
  let more = false;
  let inWord = false;
  let separate = false;
  const push = (c: string): boolean => {
    if (kept.length < chars) {
      kept.push(c);
      return true;
    }
    more = true;
    return false;
  };
  for (const c of s) {
    if (WHITE_SPACE.test(c)) {
      if (inWord) {
        inWord = false;
        separate = true;
      }
      continue;
    }
    if (!inWord) {
      inWord = true;
      if (separate && !push(" ")) break;
      separate = false;
    }
    if (!isControl(c) && !push(c)) break;
  }
  if (!more) return kept.join("");
  return `${kept.slice(0, Math.max(0, chars - 1)).join("")}…`;
}
