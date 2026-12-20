// Block media: file and link card (the editor's `views/media.tsx`; images in `image.ts`, embeds in `embed.ts`).
// URLs come from the document (re-checked) or from options (attachments).
import * as json from "../../json.ts";
import type { Node } from "../../model.ts";
import { site } from "../../urls.ts";
import { localUrlOk, rustF64 } from "./mod.ts";
import type { W } from "./mod.ts";

/** The name shown for a nameless file; a file really named so keeps `data-name`. */
const UNTITLED = "Untitled file";

/**
 * `div.os-file > span.os-file-icon + span.os-file-text > (span.os-file-name + span.os-file-meta)` structure.
 * An attachment adds a download link.
 */
export function file(w: W, n: Node): void {
  const name = n.attrStr("name") ?? "";
  w.view("div", n, "div", "os-file");
  w.blockId(n);
  w.dataAttrs(n, name === UNTITLED ? [] : ["name"]);
  w.raw(
    '><span class="os-file-icon" aria-hidden="true"></span><span class="os-file-text"><span class="os-file-name">',
  );
  w.text(name === "" ? UNTITLED : name);
  w.raw("</span>");
  const meta = fileMeta(n);
  if (meta !== "") {
    w.raw('<span class="os-file-meta">');
    w.text(meta);
    w.raw("</span>");
  }
  w.raw("</span>");
  const id = n.attrStr("attachmentId");
  if (id !== undefined) {
    download(w, w.attachmentUrl(id), name);
  }
  w.endView("div", "div");
}

/** `a.os-file-action[href][download]`, empty as in the editor once its icon is dropped; none for a refused URL. */
function download(w: W, url: string, name: string): void {
  if (!localUrlOk(url)) {
    return;
  }
  w.raw('<a class="os-file-action"');
  w.attr("href", url);
  w.attr("download", name);
  w.attr("aria-label", `Download ${name}`);
  w.raw("></a>");
}

/** `PDF · 121 KB`: the mime subtype and the size, as the editor shows them. */
function fileMeta(n: Node): string {
  const mime = n.attrStr("mime");
  const ext = mime === undefined ? undefined : (mime.slice(mime.lastIndexOf("/") + 1) as string).toUpperCase();
  const s = json.asF64(json.get(n.attrs, "size"));
  const size = s === undefined ? undefined : formatBytes(s);
  return [ext, size].filter((x): x is string => x !== undefined && x !== "").join(" · ");
}

/** The editor's `formatBytes` (JS rounding: halves round up). */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n)) {
    return "";
  }
  if (n < 1024.0) {
    return `${rustF64(n)} B`;
  }
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024.0;
  let i = 0;
  while (v >= 1024.0 && i < units.length - 1) {
    v /= 1024.0;
    i += 1;
  }
  const unit = units[i] ?? "TB";
  if (v < 10.0) {
    return `${(Math.floor(v * 10.0 + 0.5) / 10.0).toFixed(1)} ${unit}`;
  }
  return `${rustF64(Math.floor(v + 0.5))} ${unit}`;
}

/**
 * `div.os-linkcard[data-variant=text] > a[href] > span.os-linkcard-text > span.os-linkcard-site >
 * span.os-linkcard-domain > b` + `span.os-linkcard-title` (the server does not unfurl).
 */
export function linkCard(w: W, n: Node): void {
  const url = n.attrStr("url");
  w.view("div", n, "div", "os-linkcard");
  w.raw(' data-variant="text"');
  w.blockId(n);
  w.dataAttrs(n, ["url"]);
  w.raw("><a");
  if (url !== undefined) {
    w.link(url, "linkCard", "url");
  }
  w.raw(
    '><span class="os-linkcard-text"><span class="os-linkcard-site"><span class="os-linkcard-domain"><b>',
  );
  w.text(url === undefined ? "" : site(url));
  w.raw('</b></span></span><span class="os-linkcard-title">');
  w.text(url !== undefined && url !== "" ? url : "Link");
  w.raw("</span></span></a>");
  w.endView("div", "div");
}
