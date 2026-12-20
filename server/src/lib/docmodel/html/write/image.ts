// Images match the editor's `ImageView` and never load directly from third parties.
// Attachments use their URL; https sources are proxied or shown in a pending box linking to the original.
import { Relative, urlAllowed } from "../../attrs.ts";
import type { Node } from "../../model.ts";
import { toAsciiLowercase } from "../../rs.ts";
import { site } from "../../urls.ts";
import { docUrlOk, int, siteRelative, u64Str } from "./mod.ts";
import type { W } from "./mod.ts";

/** What the frame shows. */
type Body =
  /** A Docs URL (attachment or proxied image). */
  | { kind: "Img"; url: string }
  /** An https image the host has not proxied: host name and an "Open original" link. */
  | { kind: "Pending"; src: string }
  | { kind: "Missing" };

/** `figure.os-image[data-align] > div.os-image-frame[style=width:Npx] > (img | pending | missing)` + caption. */
export function image(w: W, n: Node): void {
  const b = body(w, n);
  const c = n.attrStr("caption");
  const caption = c !== undefined && c !== "" ? c : undefined;
  const skip = shownAttrs(n, b);
  if (caption !== undefined) skip.push("caption");
  w.view("div", n, "figure", "os-image");
  w.attr("data-align", n.attrStr("align") ?? "center");
  w.blockId(n);
  w.dataAttrs(n, skip);
  w.raw('><div class="os-image-frame"');
  const align = n.attrStr("align");
  const bleed = align === "wide" || align === "full";
  const width = bleed ? undefined : int(n, "width");
  const px = width ?? int(n, "naturalWidth");
  if (px !== undefined) {
    w.attr("style", `width:${u64Str(px)}px`);
  }
  w.raw(">");
  switch (b.kind) {
    case "Img":
      img(w, n, b.url);
      break;
    case "Pending":
      pending(w, n, b.src);
      break;
    case "Missing":
      missing(w, n);
      break;
  }
  w.raw("</div>");
  if (caption !== undefined) {
    w.raw("<figcaption>");
    w.text(caption);
    w.raw("</figcaption>");
  }
  w.endView("div", "figure");
}

/** The attachment URL; else an https `src` through the proxy when it answers another URL; else pending or missing. */
function body(w: W, n: Node): Body {
  const id = n.attrStr("attachmentId");
  if (id !== undefined) {
    const url = w.attachmentUrl(id);
    return ownSrc(url) ? { kind: "Img", url } : { kind: "Missing" };
  }
  const src = n.attrStr("src");
  if (src === undefined || !https(src)) {
    return { kind: "Missing" };
  }
  const proxy = w.opts.imageProxy;
  const p = proxy === undefined ? undefined : proxy(src);
  const proxied = p !== undefined && p !== src && ownSrc(p) ? p : undefined;
  if (proxied !== undefined) return { kind: "Img", url: proxied };
  if (n.attrStr("blobId") === undefined) return { kind: "Pending", src };
  return { kind: "Missing" };
}

/** The editor's `httpsOnly` on a `src` that passes the schema's rule. */
function https(src: string): boolean {
  return toAsciiLowercase(src.slice(0, 8)) === "https://" && docUrlOk("image", "src", src);
}

/** An https URL or a same-site path (the editor's `safeSrc`), from options: never http, data or javascript. */
function ownSrc(url: string): boolean {
  return urlAllowed(url, ["https"], Relative.Refused) || siteRelative(url);
}

/** Attrs the markup shows exactly, so they do not ride as `data-*`. */
function shownAttrs(n: Node, b: Body): string[] {
  const skip = ["align"];
  switch (b.kind) {
    case "Img":
      skip.push("alt");
      for (const k of ["naturalWidth", "naturalHeight"]) {
        if (int(n, k) !== undefined) skip.push(k);
      }
      break;
    case "Pending": {
      skip.push("src");
      const alt = n.attrStr("alt") ?? "";
      if (alt !== "" && alt !== pendingLabel(b.src)) skip.push("alt");
      break;
    }
    case "Missing":
      break;
  }
  return skip;
}

/** The pending box's label without an alt text: `Image from <host>`. */
export function pendingLabel(src: string): string {
  return `Image from ${site(src)}`;
}

/** `aspect-ratio: W / H` from the stored natural size, only from positive integers. */
function ratio(n: Node): string | undefined {
  const w = int(n, "naturalWidth");
  if (w === undefined) return undefined;
  const h = int(n, "naturalHeight");
  if (h === undefined) return undefined;
  return `aspect-ratio:${u64Str(w)} / ${u64Str(h)}`;
}

/** `<img>`, always lazy, with `width`/`height` and the ratio when the size is stored (the editor's `ImageBody`). */
function img(w: W, n: Node, src: string): void {
  w.raw("<img");
  w.attr("src", src);
  w.attr("alt", n.attrStr("alt") ?? "");
  for (const [attr, key] of [
    ["width", "naturalWidth"],
    ["height", "naturalHeight"],
  ] as const) {
    const v = int(n, key);
    if (v !== undefined) {
      w.attr(attr, u64Str(v));
    }
  }
  const style = ratio(n);
  if (style !== undefined) {
    w.attr("style", style);
  }
  w.raw(' loading="lazy" decoding="async">');
}

/** `div.os-image-missing.is-pending[role=img] > span.os-image-host + a[href=src] "Open original"` (`ImagePending`). */
function pending(w: W, n: Node, src: string): void {
  const a = n.attrStr("alt");
  const alt = a !== undefined && a !== "" ? a : pendingLabel(src);
  w.raw('<div class="os-image-missing is-pending" role="img"');
  w.attr("aria-label", alt);
  w.attrOpt("style", ratio(n));
  w.raw('><span class="os-image-host">');
  w.text(site(src));
  w.raw("</span><a");
  w.attr("href", src);
  w.raw(' rel="noopener noreferrer nofollow" target="_blank">Open original</a></div>');
}

function missing(w: W, n: Node): void {
  const a = n.attrStr("alt");
  const alt = a !== undefined && a !== "" ? a : "Image unavailable";
  w.raw('<div class="os-image-missing" role="img"');
  w.attr("aria-label", alt);
  w.attrOpt("style", ratio(n));
  w.raw("><span>Image unavailable</span></div>");
}
