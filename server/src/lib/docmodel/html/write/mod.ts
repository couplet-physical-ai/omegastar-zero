// Document → static HTML in the editor's `DocStatic` structure (see `DIFFERENCES.md`).
// Text and attribute values are escaped. Document URLs are checked against the schema's schemes.
import type { HtmlOpts } from "../mod.ts";
import { kebab } from "../tags.ts";
import { Relative, urlAllowed, urlOkFor } from "../../attrs.ts";
import * as json from "../../json.ts";
import type { Json } from "../../json.ts";
import type { Doc, Node } from "../../model.ts";
import { schema } from "../../schema.ts";
import { renderer } from "./blocks.ts";
import { head } from "./css.ts";
import * as marker from "./marker.ts";
import { Toc } from "./views.ts";

export * as image from "./image.ts";

const ATTACHMENT_URL = "/api/v1/docs/attachments/{id}/content";

export function render(doc: Doc, opts: HtmlOpts): string {
  const w = new W(opts, doc);
  if (opts.standalone) {
    head(w.out, opts.title);
  }
  w.raw('<div class="os-doc os-doc--');
  w.raw(opts.width);
  w.raw('" data-static="true"><div><div class="os-doc-body">');
  for (const b of doc.blocks()) {
    w.block(b);
  }
  w.raw("</div></div></div>");
  if (opts.standalone) {
    w.raw("</body></html>\n");
  }
  return w.out.join("");
}

/** The writer: output chunks, options, the document and the table-of-contents state. */
export class W {
  out: string[] = [];
  toc: Toc = new Toc();

  constructor(
    readonly opts: HtmlOpts,
    readonly doc: Doc,
  ) {}

  block(n: Node): void {
    const write = renderer(n.type);
    if (write !== undefined) write(this, n);
    else if (marker.isBlock(n.type)) marker.block(this, n);
    else for (const c of n.content) this.block(c);
  }

  children(n: Node): void {
    for (const c of n.content) this.block(c);
  }

  raw(s: string): void {
    this.out.push(s);
  }

  text(s: string): void {
    escape(this.out, s);
  }

  attr(name: string, value: string): void {
    this.out.push(" ", name, '="');
    escape(this.out, value);
    this.out.push('"');
  }

  attrOpt(name: string, value: string | undefined): void {
    if (value !== undefined) this.attr(name, value);
  }

  /** `data-block-id` (+ `id="b-…"` with `anchors`; headings write their own `h-` id). */
  blockId(n: Node): void {
    const id = n.blockId();
    if (id === undefined) return;
    this.attr("data-block-id", id);
    if (this.opts.anchors && n.type !== "heading") {
      this.attr("id", `b-${id}`);
    }
  }

  /** Every non-default attr except `blockId` and `skip` (shown exactly by the markup) as a kebab-case `data-*`. */
  dataAttrs(n: Node, skip: readonly string[]): void {
    const found = schema().node(n.type);
    if (found === undefined) return;
    const spec = found[1];
    for (const a of spec.attrs) {
      const v = json.get(n.attrs, a.name);
      if (v === undefined || v === null) continue;
      const shown = a.name !== "blockId" && !a.stripOnWrite && !skip.includes(a.name);
      if (!shown) continue;
      if (!json.eq(v, a.default)) {
        this.attr(`data-${kebab(a.name)}`, valueText(v));
      }
    }
  }

  /** Opens a node view: `<outer class="node-<type> os-node"><tag class="…"` (the caller adds attributes and `>`). */
  view(outer: string, n: Node, tag: string, cls: string): void {
    this.raw("<");
    this.raw(outer);
    this.raw(' class="node-');
    this.text(n.type);
    this.raw(' os-node"><');
    this.raw(tag);
    this.attr("class", cls);
  }

  endView(outer: string, tag: string): void {
    for (const t of [tag, outer]) {
      this.raw("</");
      this.raw(t);
      this.raw(">");
    }
  }

  /** `href` plus `target`/`rel` (as the editor's link mark) when the document's URL passes `kind.attr`'s rule. */
  link(url: string, kind: string, attr: string): boolean {
    if (!docUrlOk(kind, attr, url)) {
      return false;
    }
    this.attr("href", url);
    this.raw(' target="_blank" rel="noopener noreferrer nofollow"');
    return true;
  }

  /** `href` for an internal URL built from options (pages, attachments, entities): also a same-site path. */
  hrefLocal(url: string): void {
    if (localUrlOk(url)) {
      this.attr("href", url);
    }
  }

  base(): string {
    return trimEndSlashes(this.opts.baseUrl ?? "");
  }

  /** A document's same-origin path (`/d/…`) on `baseUrl` when one is set; fragments and absolute URLs as stored. */
  onBase(href: string): string {
    const base = this.base();
    const full = `${base}${href}`;
    const rebase = href.startsWith("/") && base !== "" && localUrlOk(full);
    return rebase ? full : href;
  }

  /** `{base}/d/{pageId}` (+ `#b-{target}`). */
  pageUrl(page: string, target: string | undefined): string {
    const t = target === undefined ? "" : `#b-${target}`;
    return `${this.base()}/d/${page}${t}`;
  }

  attachmentUrl(id: string): string {
    return (this.opts.attachmentUrl ?? ATTACHMENT_URL).split("{id}").join(id);
  }

  pageTitle(pageId: string): string | undefined {
    const f = this.opts.pageTitle;
    return f === undefined ? undefined : f(pageId);
  }
}

/** `str::trim_end_matches('/')`. */
function trimEndSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0x2f) end--;
  return s.slice(0, end);
}

/** A URL from the document re-checked by the rule of attr `attr` of node or mark `kind`. */
export function docUrlOk(kind: string, attr: string, url: string): boolean {
  return urlOkFor(kind, attr, url);
}

const LOCAL_SCHEMES: readonly string[] = ["http", "https", "omegastar"];

/** An http(s)/omegastar URL or a same-site path or fragment, built from options (pages, files, entities). */
export function localUrlOk(url: string): boolean {
  return urlAllowed(url, LOCAL_SCHEMES, Relative.Allowed);
}

/** A same-site path (`/d/…`, not `//`), from options rather than the document. */
export function siteRelative(url: string): boolean {
  return url.startsWith("/") && urlAllowed(url, [], Relative.Allowed);
}

export function valueText(v: Json): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(valueText).join(",");
  // `Value::to_string()`: compact serde_json (numbers as serde writes them, keys sorted).
  return json.stringify(v);
}

/** An integer as Rust prints a `u64` (exact digits, never an exponent). */
export function u64Str(n: number): string {
  return Number.isSafeInteger(n) ? String(n) : BigInt(n).toString();
}

/** Shortest round-trip digits and the decimal exponent of a finite `v` (`v = D[0].D[1..] × 10^e`), and the sign. */
function digits(v: number): [boolean, string, number] {
  const s = Math.abs(v).toExponential();
  const e = s.indexOf("e");
  return [v < 0 || Object.is(v, -0), s.slice(0, e).replace(".", ""), Number(s.slice(e + 1))];
}

/** Rust's `Display` for a finite `f64`: shortest digits, never an exponent, no `.0` on an integral value. */
export function rustF64(v: number): string {
  const [neg, d, e] = digits(v);
  const len = d.length;
  let s: string;
  if (d === "0") s = "0";
  else if (e >= len - 1) s = `${d}${"0".repeat(e - len + 1)}`;
  else if (e >= 0) s = `${d.slice(0, e + 1)}.${d.slice(e + 1)}`;
  else s = `0.${"0".repeat(-e - 1)}${d}`;
  return neg ? `-${s}` : s;
}

/** A positive integer attr (`2.0` counts, like the editor's `posInt`): the only numbers that reach a style. */
export function int(n: Node, key: string): number | undefined {
  const v = json.get(n.attrs, key);
  if (v === undefined) return undefined;
  let r = json.asU64(v);
  if (r === undefined) {
    const f = json.asF64(v);
    if (f !== undefined && Number.isInteger(f) && f >= 1 && f <= MAX_SAFE) r = f;
  }
  return r !== undefined && r > 0 ? r : undefined;
}

/** `Number.MAX_SAFE_INTEGER`, the largest size the schema accepts. */
const MAX_SAFE = 9_007_199_254_740_991;

const ESCAPES = /[&<>"']/;
const ESCAPES_G = /[&<>"']/g;
const REPLACEMENTS: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes `& < > " '` for text and double-quoted attribute values. */
export function escape(out: string[], s: string): void {
  out.push(ESCAPES.test(s) ? s.replace(ESCAPES_G, (c) => REPLACEMENTS[c] as string) : s);
}
