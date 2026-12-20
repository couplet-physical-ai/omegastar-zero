// Consumer view of `toMarkdown`: raw HTML and GFM must yield only tags and links present in the document.
// Bare `www.` or `scheme://` text is allowed only inside URLs made by the document.
import { AttrType, type Doc, type Node, docSchema, mentionPersonId } from "../../index.ts";
import * as json from "../../json.ts";
import { type Event, Options, type Range } from "../../cmark/lib.ts";
import { Parser } from "../../cmark/mod.ts";
import { fromUtf8, utf16ToByte, utf8 } from "../../rs.ts";

/** What the document may make a renderer produce. */
export class Allowed {
  tags = new Set<string>(["u"]);
  hrefs = new Set<string>();
  srcs = new Set<string>();
  urls: string[] = [];
}

const MARK_TAGS: readonly [string, string][] = [
  ["bold", "strong"],
  ["italic", "em"],
  ["strike", "s"],
  ["underline", "u"],
  ["subscript", "sub"],
  ["superscript", "sup"],
  ["highlight", "mark"],
  ["textColor", "span"],
];

/** The writer's own tags for `d`: one per mark kind it holds, `br` for hard breaks, and the empty `u` of its guard. */
export function allowed(d: Doc): Allowed {
  const a = new Allowed();
  const stack: Node[] = [d.root()];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    collect(n, a);
    stack.push(...n.content);
  }
  return a;
}

function collect(n: Node, a: Allowed): void {
  for (const m of n.marks) {
    for (const [k, t] of MARK_TAGS) if (k === m.type) a.tags.add(t);
    const href = json.asStr(json.get(m.attrs, "href"));
    if (href !== undefined) {
      a.hrefs.add(href);
      a.urls.push(href);
    }
  }
  const id = mentionPersonId(n);
  if (id !== undefined) a.hrefs.add(`person:${id}`);
  if (n.type === "hardBreak" || (n.text !== undefined && (n.text.includes("\n") || n.text.includes("\r")))) {
    a.tags.add("br");
  }
  const spec = docSchema().node(n.type)?.[1];
  for (const attr of spec?.attrs ?? []) {
    if (attr.kind !== AttrType.Url) continue;
    const u = n.attrStr(attr.name);
    if (u !== undefined) {
      a.urls.push(u);
      if (n.type === "image") a.srcs.add(u);
    }
  }
}

function consumer(): number {
  return Options.ENABLE_TABLES | Options.ENABLE_TASKLISTS | Options.ENABLE_STRIKETHROUGH | Options.ENABLE_GFM;
}

/** The markdown as UTF-8 bytes (every parser range indexes these). */
class Src {
  readonly bytes: Uint8Array;
  constructor(readonly text: string) {
    this.bytes = utf8(text);
  }
}

/** `Err` (a thrown `Error`) names the first tag, link or bare URL in `md` that the document did not make. */
export function inert(md: string, a: Allowed): void {
  const src = new Src(md);
  const spans = urlSpans(md, a.urls);
  let inCode = false;
  for (const [ev, r] of Parser.newExt(md, consumer()).intoOffsetIter() as Iterable<[Event, Range]>) {
    if (ev.kind === "Start" && ev.tag.kind === "CodeBlock") inCode = true;
    else if (ev.kind === "End" && ev.tag.kind === "CodeBlock") inCode = false;
    event(ev, src, r, a, spans, inCode);
  }
}

function event(ev: Event, src: Src, r: Range, a: Allowed, spans: Range[], inCode: boolean): void {
  switch (ev.kind) {
    case "Html":
    case "InlineHtml":
      rawOk(ev.text, a);
      return;
    case "Start":
      if (ev.tag.kind === "Link") known(a.hrefs, ev.tag.destUrl, "link");
      else if (ev.tag.kind === "Image") known(a.srcs, ev.tag.destUrl, "image");
      return;
    case "Text":
      if (!inCode) bareUrls(src, r, spans);
      return;
    default:
      return;
  }
}

function known(set: Set<string>, url: string, what: string): void {
  if (!set.has(url)) throw new Error(`${what} to ${JSON.stringify(url)}, which the document does not hold`);
}

/** Raw HTML passed through: comments that cannot end early, and the writer's own tags only. */
function rawOk(h: string, a: Allowed): void {
  let rest = h;
  for (let i = rest.indexOf("<"); i >= 0; i = rest.indexOf("<")) {
    rest = rest.slice(i);
    rest = rest.startsWith("<!--") ? comment(rest.slice(4), h) : tag(rest, h, a);
  }
}

/** The text after a comment whose body starts `body`, if it cannot end early. */
function comment(body: string, h: string): string {
  const end = body.indexOf("-->");
  if (end < 0) throw new Error(`unterminated comment in ${JSON.stringify(h)}`);
  const inner = body.slice(0, end);
  if (inner.startsWith(">") || inner.startsWith("->") || inner.includes("--!>")) {
    throw new Error(`comment ends early: ${JSON.stringify(h)}`);
  }
  return body.slice(end + 3);
}

function isAsciiAlphabetic(c: string | undefined): boolean {
  return c !== undefined && /^[A-Za-z]$/.test(c);
}

/** The text after the `<` that starts `rest`: past the tag when it is one (it must be the writer's own). */
function tag(rest: string, h: string, a: Allowed): string {
  const c = rest[1];
  const tagish = c !== undefined && (isAsciiAlphabetic(c) || c === "/" || c === "!" || c === "?");
  if (!tagish) return rest.slice(1);
  const end = rest.indexOf(">");
  if (end < 0) throw new Error(`unterminated tag in ${JSON.stringify(h)}`);
  const t = rest.slice(0, end + 1);
  if (!ownTag(t, a)) throw new Error(`raw tag ${JSON.stringify(t)} in ${JSON.stringify(h)}`);
  return rest.slice(end + 1);
}

const color = (v: string): boolean => {
  if (!v.startsWith('data-color="') || !v.endsWith('"') || v.length < 'data-color="'.length + 1) return false;
  const c = v.slice('data-color="'.length, v.length - 1);
  return c !== "" && /^[a-z]+$/.test(c);
};

function ownTag(t: string, a: Allowed): boolean {
  let inner = t.slice(1, t.length - 1);
  const close = inner.startsWith("/");
  if (close) inner = inner.slice(1);
  const sp = inner.indexOf(" ");
  const name = sp < 0 ? inner : inner.slice(0, sp);
  const attrs = sp < 0 ? "" : inner.slice(sp + 1);
  const attrsOk = attrs === "" || (!close && (name === "mark" || name === "span") && color(attrs));
  return a.tags.has(name) && attrsOk;
}

/** Byte ranges of the document's own URLs where `md` writes them verbatim (bare directive values, destinations). */
function urlSpans(md: string, urls: string[]): Range[] {
  const out: Range[] = [];
  for (const u of urls) {
    if (u === "") continue;
    const len = utf8(u).length;
    for (let p = md.indexOf(u); p >= 0; p = md.indexOf(u, p + u.length)) {
      const start = utf16ToByte(md, p);
      out.push({ start, end: start + len });
    }
  }
  return out;
}

const isAsciiAlnumByte = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isAsciiAlphaByte = (b: number): boolean => (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);
const isCharStart = (bytes: Uint8Array, i: number): boolean =>
  i <= 0 || i >= bytes.length || ((bytes[i] as number) & 0xc0) !== 0x80;

/** GFM's extended autolinks (`www.` after a non-alphanumeric, `letters://`) in text, outside the document's URLs. */
function bareUrls(src: Src, r: Range, spans: Range[]): void {
  const b = src.bytes;
  const len = b.length;
  // `md.get(r)`: nothing when the range is out of bounds or splits a character.
  if (r.start > r.end || r.end > len || !isCharStart(b, r.start) || !isCharStart(b, r.end)) return;
  const lower = (i: number): number => {
    const x = b[i] as number;
    return x >= 0x41 && x <= 0x5a ? x + 0x20 : x;
  };
  for (let at = r.start; at < r.end; at++) {
    if (!isCharStart(b, at)) continue;
    const c = b[at] as number;
    // The previous character: only its ASCII class matters (a non-ASCII character is neither).
    const before = at === 0 ? undefined : (b[at - 1] as number);
    const www =
      (c === 0x77 || c === 0x57) &&
      at + 4 <= len &&
      lower(at) === 0x77 &&
      lower(at + 1) === 0x77 &&
      lower(at + 2) === 0x77 &&
      b[at + 3] === 0x2e &&
      (before === undefined || !isAsciiAlnumByte(before));
    const scheme =
      c === 0x3a &&
      at + 3 <= len &&
      b[at + 1] === 0x2f &&
      b[at + 2] === 0x2f &&
      before !== undefined &&
      isAsciiAlphaByte(before);
    if ((www || scheme) && !spans.some((s) => s.start <= at && at < s.end)) {
      let lo = Math.max(0, at - 20);
      while (!isCharStart(b, lo)) lo--;
      let hi = Math.min(at + 20, len);
      while (!isCharStart(b, hi)) hi++;
      const near = fromUtf8(b.subarray(lo, hi));
      throw new Error(`bare URL a GFM renderer would link at ${at}: ${JSON.stringify(near)}`);
    }
  }
}
