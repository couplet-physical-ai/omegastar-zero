// Atom nodes (inline atoms and leaf blocks) get `data-*` attrs plus facts from their own markup.
// Forms include `DocStatic` views (`span.os-status > span.os-status-text`, …) and older `data-type` elements.
import type { Dom, El } from "../arena.ts";
import { urlOkFor } from "../../attrs.ts";
import * as json from "../../json.ts";
import { Node } from "../../model.ts";
import { trim } from "../../rs.ts";
import { asWrittenPasted, embedProvider, removedLink, safeTitle } from "../../urls.ts";
import { find, findBy } from "./blocks.ts";
import { collapse } from "./flow.ts";
import type { Flow } from "./flow.ts";
import type { Ctx, Reader } from "./mod.ts";
import { complete, dataAttrs, fit, kind as ownKind, link } from "./own.ts";
import type { Attrs } from "./own.ts";

export function block(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const k0 = ownKind(el);
  if (k0 === undefined) return;
  const [k, attrs] = withExtras(r, el, k0);
  const url = refusedUrl(k, attrs);
  if (url !== undefined) {
    refusedCard(r, el, flow, url);
    return;
  }
  const done = complete(k, attrs);
  if (done !== undefined) {
    const node = r.node(k, done, []);
    flow.block(node);
  } else {
    fallback(r, el, ctx, flow);
  }
}

export function inline(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const k0 = ownKind(el);
  if (k0 === undefined) return;
  const [k, attrs] = withExtras(r, el, k0);
  const done = complete(k, attrs);
  if (done !== undefined) {
    const node = r.node(k, done, []);
    node.marks = ctx.marks.map((m) => m.clone());
    flow.inline(node);
  } else {
    fallback(r, el, ctx, flow);
  }
}

/** An incomplete atom keeps its text. It keeps its link when the href is safe. */
function fallback(r: Reader, el: El, ctx: Ctx, flow: Flow): void {
  const own = el.attr("href");
  const m = own === undefined ? undefined : link(own);
  let inner = ctx;
  if (m !== undefined) {
    inner = ctx.withMark(m);
  } else if (own !== undefined) {
    r.refuse("link", own);
  }
  r.walkChildren(el.id, inner, flow);
}

type Extra = (r: Reader, el: El, attrs: Attrs) => void;

const EXTRAS: readonly (readonly [string, Extra])[] = [
  ["embed", urlFromLink],
  ["linkCard", urlFromLink],
  ["file", fileName],
  ["pageLink", pageFromHref],
  ["date", dateFromTime],
  ["status", statusText],
  ["emoji", emoji],
  ["math", latexFromText],
  ["mention", mentionLabel],
];

/** `data-*` attrs plus what the element's own markup says; an embed off the allow-list becomes a link card. */
function withExtras(r: Reader, el: El, k: string): [string, Attrs] {
  const attrs = dataAttrs(el, k);
  const extra = EXTRAS.find(([n]) => n === k);
  if (extra !== undefined) extra[1](r, el, attrs);
  const url = json.asStr(json.get(attrs, "url"));
  const embeddable = url === undefined ? undefined : embedProvider(url);
  if (k === "embed") {
    if (embeddable !== undefined) {
      json.set(attrs, "provider", embeddable);
      return ["embed", attrs];
    }
    return ["linkCard", attrs];
  }
  return [k, attrs];
}

function setIfMissing(attrs: Attrs, key: string, value: string | undefined): void {
  if (value !== undefined && !json.has(attrs, key)) json.set(attrs, key, value);
}

/** The element's own `href`, else the first link inside it (the view's foot link or card). */
function href(r: Reader, el: El): string | undefined {
  const own = el.attr("href");
  if (own !== undefined) return own;
  return findBy(r.dom, el.id, (e) => e.name === "a" && e.attr("href") !== undefined)?.attr("href");
}

function urlFromLink(r: Reader, el: El, attrs: Attrs): void {
  const h = href(r, el);
  setIfMissing(attrs, "url", h === undefined ? undefined : asWrittenPasted(h));
}

/** The url of a link card or embed when the schema's rule refuses it. */
function refusedUrl(k: string, attrs: Attrs): string | undefined {
  if (k !== "embed" && k !== "linkCard") return undefined;
  const url = json.asStr(json.get(attrs, "url"));
  if (url === undefined) return undefined;
  return urlOkFor(k, "url", url) ? undefined : url;
}

/** A card or embed with a refused URL becomes a paragraph of its visible title or label, if safe.
 * Otherwise, the placeholder names at most the host. The URL itself never becomes text.
 */
function refusedCard(r: Reader, el: El, flow: Flow, url: string): void {
  r.refuse(el.hasClass("os-embed") ? "embed" : "card", url);
  const id = labelOf(r.dom, el);
  const title = id === undefined ? undefined : safeTitle(collapse(r.rawText(id)), url);
  const text = title ?? removedLink(url);
  const para = r.node("paragraph", {}, [Node.text(text, [])]);
  flow.block(para);
}

/** Finds a card's title (`span.os-linkcard-title`) or an embed's label (the poster's `<b>`).
 * In older `a[data-type]` markup, the link itself supplies the label.
 */
function labelOf(dom: Dom, el: El): number | undefined {
  const embed = el.hasClass("os-embed");
  const found = findBy(dom, el.id, (e) => (embed ? e.name === "b" : e.hasClass("os-linkcard-title")));
  if (found !== undefined) return found.id;
  return el.name === "a" ? el.id : undefined;
}

/** `data-name`, else `span.os-file-name` ("Untitled file" stands for no name), else the element's text. */
function fileName(r: Reader, el: El, attrs: Attrs): void {
  if (json.has(attrs, "name")) return;
  const view = findBy(r.dom, el.id, (e) => e.hasClass("os-file-name"));
  const text = r.rawText((view ?? el).id);
  const name = view !== undefined ? (text === "Untitled file" ? "" : text) : trim(collapse(text));
  setIfMissing(attrs, "name", fit(name, 512));
}

/** A mention's label from its `@Name` text when no `data-label` says it (never the writer's own stand-ins). */
function mentionLabel(r: Reader, el: El, attrs: Attrs): void {
  const text = collapse(r.rawText(el.id));
  let name = trim(text);
  let i = 0;
  while (i < name.length && name.charCodeAt(i) === 0x40) i++;
  name = trim(name.slice(i));
  const standIn = name === "" || name === "someone" || name === "unknown user";
  setIfMissing(attrs, "label", standIn ? undefined : fit(name, 200));
}

/** First `n` chars (code points) of `s`. */
function takeChars(s: string, n: number): string {
  let end = 0;
  let count = 0;
  for (const c of s) {
    if (count === n) break;
    end += c.length;
    count++;
  }
  return s.slice(0, end);
}

/** `…/d/<pageId>` deep links. */
function pageFromHref(r: Reader, el: El, attrs: Attrs): void {
  const h = href(r, el);
  const rest = h === undefined ? undefined : h.split("/d/")[1];
  setIfMissing(attrs, "pageId", rest === undefined ? undefined : takeChars(rest, 36));
}

/** `datetime` on the element or on its `<time>`. */
function dateFromTime(r: Reader, el: El, attrs: Attrs): void {
  const time = el.name === "time" ? el : find(r.dom, el.id, "time");
  const d = time?.attr("datetime");
  setIfMissing(attrs, "date", d === undefined ? undefined : takeChars(d, 10));
}

/** `data-text`, else the view's text (`is-empty` shows a placeholder, the text is ""). */
function statusText(r: Reader, el: El, attrs: Attrs): void {
  if (json.has(attrs, "text")) return;
  const text = el.hasClass("is-empty") ? "" : r.rawText(el.id);
  setIfMissing(attrs, "text", fit(text, 64));
}

/** The name from `data-name` or `aria-label`; the emoji is the text unless the view is `is-empty`. Older
 * `data-type` markup showed the `:name:` shortcode instead of a missing character. */
function emoji(r: Reader, el: El, attrs: Attrs): void {
  setIfMissing(attrs, "name", el.attr("aria-label"));
  const text = r.rawText(el.id);
  const n = json.asStr(json.get(attrs, "name"));
  const shortcode = n === undefined ? undefined : `:${n}:`;
  const legacyPlaceholder = !el.hasClass("os-emoji") && shortcode === text;
  if (text.length > 0 && !el.hasClass("is-empty") && !legacyPlaceholder) setIfMissing(attrs, "char", text);
}

function latexFromText(r: Reader, el: El, attrs: Attrs): void {
  if (!json.has(attrs, "latex")) {
    const text = r.rawText(el.id);
    setIfMissing(attrs, "latex", text);
  }
}
