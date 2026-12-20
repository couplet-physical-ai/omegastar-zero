// Images: pasted `<img>`, `<figure>`, our `figure.os-image` (attrs as `data-*`, natural size on the `<img>`,
// the pending box's link) and the older `figure[data-type=image]`. A refused `src` leaves its alt text.
import type { Dom, El } from "../arena.ts";
import { pendingLabel } from "../write/image.ts";
import { urlOkFor } from "../../attrs.ts";
import * as json from "../../json.ts";
import type { JsonObject } from "../../json.ts";
import { Node } from "../../model.ts";
import { parseU64, trim } from "../../rs.ts";
import { asWrittenPasted, removedImage } from "../../urls.ts";
import { find, findBy } from "./blocks.ts";
import { collapse } from "./flow.ts";
import type { Flow } from "./flow.ts";
import { Origin, block } from "./mod.ts";
import type { Ctx, Reader } from "./mod.ts";
import { complete, dataAttrs, fit } from "./own.ts";

type Attrs = JsonObject;

/** `<img>`: an image with an http(s) source; a refused source leaves the alt text or a placeholder (noted). */
export function image(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const attrs: Attrs = {};
  const bad = imgAttrs(el, attrs, "Foreign");
  if (bad !== undefined) {
    r.refuse("image", bad);
    flow.text(altOr(attrs, bad), ctx.marks, "Keep");
    return;
  }
  const done = complete("image", attrs);
  if (done === undefined || json.asStr(json.get(done, "src")) === undefined) return;
  const node = r.node("image", done, []);
  flow.block(node);
}

/** `src`, `alt` and (for foreign images) `width` from an `<img>`, unless the figure's `data-*` already set them;
 * returns the source the rule refused when no other one was usable. */
function imgAttrs(img: El, attrs: Attrs, own: Origin): string | undefined {
  const refused = takeSrc(img, attrs);
  const alt = img.attr("alt");
  if (alt !== undefined && !json.has(attrs, "alt")) json.set(attrs, "alt", fit(alt, 1000));
  const w = img.attr("width");
  const parsed = w === undefined ? undefined : parseU64(trim(w));
  const width = parsed !== undefined && parsed >= 16 && parsed <= 4000 ? parsed : undefined;
  if (width !== undefined && own === "Foreign") json.set(attrs, "width", width);
  return refused;
}

/** The first of `src`, `data-src` (lazy loaders) the rule allows; else the refused one. */
function takeSrc(img: El, attrs: Attrs): string | undefined {
  if (json.has(attrs, "src") || json.has(attrs, "attachmentId")) return undefined;
  const given: string[] = [];
  for (const s of [img.attr("src"), img.attr("data-src")]) {
    if (s === undefined) continue;
    const u = asWrittenPasted(s);
    if (u.length > 0) given.push(u);
  }
  const ok = given.find((s) => srcOk(s));
  if (ok !== undefined) {
    json.set(attrs, "src", ok);
    return undefined;
  }
  return given[0];
}

/** The image `src` rule (`url_ok`), on the URL as written. */
function srcOk(s: string): boolean {
  return urlOkFor("image", "src", s);
}

/** The alt text, else a placeholder naming at most the host: the refused URL never becomes text. */
function altOr(attrs: Attrs, bad: string): string {
  const alt = json.asStr(json.get(attrs, "alt"));
  return alt !== undefined && trim(alt).length > 0 ? alt : removedImage(bad);
}

/** Our view's `<img width height>` is the stored natural size (the older `data-type` markup wrote the shown size). */
function naturalSize(img: El, attrs: Attrs): void {
  for (const [attr, key] of [
    ["width", "naturalWidth"],
    ["height", "naturalHeight"],
  ] as const) {
    const raw = img.attr(attr);
    const v = raw === undefined ? undefined : parseU64(raw);
    if (v !== undefined && !json.has(attrs, key)) json.set(attrs, key, v);
  }
}

/** In the pending box, `src` comes from its link and `alt` from its label.
 * The generated `Image from <host>` label is not an alt. A real alt equal to it uses `data-alt`.
 */
function pending(dom: Dom, el: El, attrs: Attrs): void {
  const boxed = findBy(dom, el.id, (e) => e.hasClass("os-image-missing") && e.hasClass("is-pending"));
  if (boxed === undefined) return;
  const a = find(dom, boxed.id, "a")?.attr("href");
  const href = a === undefined ? undefined : asWrittenPasted(a);
  if (href !== undefined && !json.has(attrs, "src") && !json.has(attrs, "attachmentId")) {
    json.set(attrs, "src", href);
  }
  const src = json.asStr(json.get(attrs, "src"));
  const generated = src === undefined ? undefined : pendingLabel(src);
  const label = boxed.attr("aria-label");
  if (label !== undefined && label !== generated && !json.has(attrs, "alt")) {
    json.set(attrs, "alt", fit(label, 1000));
  }
}

/** A `<figure>` with an image: ours has `os-image` or `data-type="image"`; otherwise, its content is unwrapped. */
export function figure(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const dom = r.dom;
  const own = el.attr("data-type") === "image" || el.hasClass("os-image");
  const img = find(dom, el.id, "img");
  if (!own && img === undefined) {
    block(r, el, ctx, flow);
    return;
  }
  const attrs: Attrs = own ? dataAttrs(el, "image") : {};
  ownView(dom, el, img, attrs);
  const refused = (img === undefined ? undefined : imgAttrs(img, attrs, Origin.from(own))) ?? badSrc(attrs);
  if (refused !== undefined && !hasFile(attrs)) {
    if (own) refusedFigure(r, el, attrs, refused, flow);
    else block(r, el, ctx, flow);
    return;
  }
  caption(r, el, Origin.from(own), attrs);
  const done = complete("image", attrs);
  if (done !== undefined && (own || json.asStr(json.get(done, "src")) !== undefined)) {
    const node = r.node("image", done, []);
    flow.block(node);
  }
}

/** The `<figcaption>` (as written in ours, whitespace collapsed in pasted figures) unless `data-*` set a caption. */
function caption(r: Reader, el: El, own: Origin, attrs: Attrs): void {
  if (json.has(attrs, "caption")) return;
  const cap = find(r.dom, el.id, "figcaption");
  if (cap === undefined) return;
  const raw = r.rawText(cap.id);
  const text = own === "Ours" ? raw : trim(collapse(raw));
  json.set(attrs, "caption", fit(text, 2000));
}

/** What only our `DocStatic` view (`figure.os-image`) shows: the natural size on its `<img>`, or the pending box. */
function ownView(dom: Dom, el: El, img: El | undefined, attrs: Attrs): void {
  if (!el.hasClass("os-image")) return;
  if (img !== undefined) naturalSize(img, attrs);
  else pending(dom, el, attrs);
}

/** A `src` from `data-*` or the pending box that the rule refuses. */
function badSrc(attrs: Attrs): string | undefined {
  const s = json.asStr(json.get(attrs, "src"));
  return s !== undefined && s.length > 0 && !srcOk(s) ? s : undefined;
}

/** An attachment or blob: the image stays (without the refused `src`). */
function hasFile(attrs: Attrs): boolean {
  return ["attachmentId", "blobId"].some((k) => json.asStr(json.get(attrs, k)) !== undefined);
}

/** Our figure with a refused source and no file: a paragraph of its alt text (else a placeholder), then its caption. */
function refusedFigure(r: Reader, el: El, attrs: Attrs, bad: string, flow: Flow): void {
  r.refuse("image", bad);
  let cap = json.asStr(json.get(attrs, "caption"));
  if (cap === undefined) {
    const c = find(r.dom, el.id, "figcaption");
    cap = c === undefined ? undefined : r.rawText(c.id);
  }
  const texts = [altOr(attrs, bad)];
  if (cap !== undefined && cap.length > 0) texts.push(cap);
  for (const text of texts) {
    const para = r.node("paragraph", {}, [Node.text(text, [])]);
    flow.block(para);
  }
}
