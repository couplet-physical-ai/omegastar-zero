// Output stays inert with raw HTML and GFM autolinks enabled.
// Directive text escapes tag-like `<`, entity-like `&` and bare URLs.
// A comment that opens a line becomes an HTML block. No tag follows it.
import type { Json } from "../../json.ts";
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import type { PageTitle } from "../mod.ts";
import * as syntax from "../syntax.ts";
import { autolinkLike, entityLike, schemeColon, tagLike, tagStart, wwwDot } from "./escape.ts";

/**
 * Write this before a textblock line that could start with `[label]:` or a comment.
 * An empty underline is inline HTML and opens no HTML block. The reader treats it as nothing.
 */
export const GUARD = "<u></u>";

/** `[label]` for output. */
export function label(s: string): string {
  return harden(syntax.labelOut(s), Autolinks.Escape);
}

/** What an attr value is. */
export type AttrValue = "OwnUrl" | "Plain";
export const AttrValue = {
  OwnUrl: "OwnUrl",
  Plain: "Plain",
  from(b: boolean): AttrValue {
    return b ? "OwnUrl" : "Plain";
  },
} as const;

/** `key=value` for output; a bare value GFM would autolink is quoted and escaped unless it is the node's own URL. */
export function attr(key: string, value: string, url: AttrValue): string {
  const out = syntax.attr(key, value);
  const quoted = out.slice(key.length + 1).startsWith('"');
  if (quoted) return harden(out, Autolinks.from(url === AttrValue.Plain));
  if (url === AttrValue.OwnUrl || !autolinkLike(value)) return out;
  return `${key}="${harden(value, Autolinks.Escape)}"`;
}

/** Inline math source that reads as plain text without math support: no tag, code span, link bracket or bare URL. */
export function plainMath(latex: string): boolean {
  return !tagLike(latex) && !/[`[\]]/.test(latex) && !autolinkLike(latex);
}

/** Whether text GFM would autolink is escaped. */
type Autolinks = "Escape" | "Keep";
const Autolinks = {
  Escape: "Escape",
  Keep: "Keep",
  from(b: boolean): Autolinks {
    return b ? "Escape" : "Keep";
  },
} as const;

/** A backslash before each plain character a renderer would turn into markup (escaped pairs are kept as they are). */
function harden(s: string, autolinks: Autolinks): string {
  const chars = Array.from(s);
  const out: string[] = [];
  let i = 0;
  while (i < chars.length) {
    const c = chars[i] as string;
    const escaped = c === "\\";
    if (!escaped && risky(chars, i, autolinks)) out.push("\\");
    out.push(c);
    if (escaped) {
      const n = chars[i + 1];
      if (n !== undefined) out.push(n);
      i += 1;
    }
    i += 1;
  }
  return out.join("");
}

function risky(chars: readonly string[], i: number, autolinks: Autolinks): boolean {
  switch (chars[i]) {
    case "<": {
      const n = chars[i + 1];
      return n !== undefined && tagStart(n);
    }
    case "&":
      return entityLike(chars, i + 1);
    default:
      return autolinks === Autolinks.Escape && (wwwDot(chars, i) || schemeColon(chars, i));
  }
}

/**
 * Inline content holding a tag-like `<` anywhere (text, attrs, mark attrs, a page title): after a comment that
 * opens its line it would be raw HTML, so the writer moves it to the next line or guards the line.
 */
export function rawUnsafe(nodes: readonly Node[], pageTitle: PageTitle | undefined): boolean {
  return nodes.some((n) => nodeUnsafe(n, pageTitle));
}

function nodeUnsafe(n: Node, pageTitle: PageTitle | undefined): boolean {
  const text = n.text !== undefined && tagLike(n.text);
  if (text) return true;
  for (const [, v] of json.entries(n.attrs)) if (valueUnsafe(v)) return true;
  for (const m of n.marks) for (const [, v] of json.entries(m.attrs)) if (valueUnsafe(v)) return true;
  if (n.type !== "pageLink" || pageTitle === undefined) return false;
  const t = pageTitle(n.attrStr("pageId") ?? "");
  return t !== undefined && tagLike(t);
}

function valueUnsafe(v: Json): boolean {
  if (typeof v === "string") return tagLike(v);
  if (Array.isArray(v)) return v.some(valueUnsafe);
  return false;
}
