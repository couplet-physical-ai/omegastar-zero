// URL helpers for links: normalize what people type, a readable label for a URL, usable titles from an unfurl
// preview, and Docs page URLs.
import { safeHref } from "../../../marks";
import { isEmail } from "./userinfo";
import { htmlTrim } from "../../../../../schema/url";
import type { LinkPreview } from "../../../../types";
import { isOwnHost, ownHosts, ownOrigin } from "../../../../../host/site";

/** Longest label (characters) before it is cut with an ellipsis. */
export const LABEL_MAX = 48;
/** Longest title (characters) a link's text takes. */
export const TITLE_MAX = 120;

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
/** Docs page paths: the app's own (`/docs/pages/<id>`, `/docs/d/<id>`), and the older `/app/docs/<SPACE>/<id>` and
 *  `/d/<id>` forms, still accepted on paste. */
const PAGE_PATHS = [
  new RegExp(`^/docs/pages/(${UUID})(?:/history)?/?$`),
  new RegExp(`^/docs/d/(${UUID})/?$`),
  new RegExp(`^/app/docs/[^/]+/(${UUID})(?:/[^/]*)?/?$`),
  new RegExp(`^/d/(${UUID})/?$`),
];
const DEEP_LINK = new RegExp(`^omegastar://docs/[^/]+/(${UUID})(?:/[^/#?]*)?/?(#.*)?$`);
const BLOCK_HASH = /^#([hb])-([A-Za-z0-9_-]{6,64})$/;

export function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

const hasScheme = (s: string) => /^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^:/]+\.[a-z]{2,}:\d/i.test(s);

function hostHref(text: string): string | null {
  const withScheme = `https://${text.replace(/^\/+/, "")}`;
  const url = parseHttpUrl(withScheme);
  const host = url?.hostname ?? "";
  return (host.includes(".") || host === "localhost") && safeHref(withScheme) ? withScheme : null;
}

/** `example.com/x` → `https://example.com/x`; null when it is not a usable link. */
export function normalizeHref(input: string): string | null {
  const trimmed = htmlTrim(input);
  if (trimmed === "" || /\s/.test(trimmed)) return null;
  if (/^(?:\/(?![/\\])|#)/.test(trimmed)) return safeHref(trimmed) ? trimmed : null;
  if (hasScheme(trimmed)) return safeHref(trimmed) ? trimmed : null;
  return isEmail(trimmed) ? `mailto:${trimmed}` : hostHref(trimmed);
}

function safeDecode(text: string): string {
  try {
    return decodeURI(text);
  } catch {
    return text;
  }
}

function cutLabel(label: string, origin: string, max: number): string {
  const cut = label.slice(0, Math.max(origin.length, max - 1));
  const sep = Math.max(cut.lastIndexOf("/"), cut.lastIndexOf("-"), cut.lastIndexOf("_"));
  const head = sep > origin.length + 8 ? cut.slice(0, sep) : cut;
  return `${head.replace(/[/\-_.~]+$/, "")}…`;
}

/** `https://www.github.com/a/b?x#y` → `github.com/a/b`: shown while a title loads and when none resolves. */
export function linkLabel(raw: string, max = LABEL_MAX): string {
  const url = parseHttpUrl(raw);
  if (!url) return raw.trim();
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const origin = url.port ? `${host}:${url.port}` : host;
  let path = safeDecode(url.pathname).replace(/\/+$/, "");
  if (path === "" && url.hash.startsWith("#/")) path = `/${safeDecode(url.hash.slice(2)).replace(/\/+$/, "")}`;
  const label = `${origin}${path === "/" ? "" : path}`;
  return label.length <= max ? label : cutLabel(label, origin, max);
}

/** Collapse whitespace and control characters; cap at `TITLE_MAX` on a word. */
export function cleanTitle(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f\u200b-\u200d\u2028\u2029\ufeff]+/g, " ").replace(/\s+/g, " ").trim();
  if (flat.length <= TITLE_MAX) return flat;
  const cut = flat.slice(0, TITLE_MAX - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > TITLE_MAX * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.\-–—|·]+$/, "")}…`;
}

/** The title a link to `raw` may take from its preview, or null when it has nothing worth showing. */
export function usableTitle(preview: LinkPreview | null | undefined, raw: string): string | null {
  if (!preview?.title) return null;
  const title = cleanTitle(preview.title);
  if (title === "" || /^https?:\/\//i.test(title)) return null;
  const url = parseHttpUrl(raw);
  if (!url) return title;
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const same = [host, url.hostname.toLowerCase(), linkLabel(raw).toLowerCase(), `${host}${url.pathname}`.toLowerCase().replace(/\/+$/, "")];
  return same.includes(title.toLowerCase().replace(/\/+$/, "")) ? null : title;
}

/** A comparable key for a URL (no fragment, no trailing slash, lowercase host). */
export function urlKey(raw: string): string | null {
  const url = parseHttpUrl(raw);
  if (!url) return null;
  return `${url.protocol}//${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, "")}${url.search}`;
}

/** True when a link's text is its own URL (a "bare" link). */
export function isBareLinkText(text: string, href: string): boolean {
  const shown = text.trim();
  if (shown === "" || !/^https?:\/\//i.test(shown)) return false;
  if (shown === href.trim()) return true;
  const a = urlKey(shown);
  return a !== null && a === urlKey(href);
}

/** Links to this server (its configured hosts and their subdomains): their titles depend on who reads them, so they
 *  are never stored (bug 17). */
export function isPerViewerLink(raw: string): boolean {
  if (/^omegastar:/i.test(raw.trim())) return true;
  const host = parseHttpUrl(raw)?.hostname.toLowerCase();
  return !!host && ownHosts().some((own) => host === own || host.endsWith(`.${own}`));
}

function isAppHost(url: URL): boolean {
  const here = typeof location !== "undefined" ? location.host : "";
  return isOwnHost(url.hostname) || (!!here && url.host === here);
}

export interface PageRef {
  pageId: string;
  targetBlockId: string | null;
  /** `h-<id>` / `b-<id>` (what `openPage` takes), from the URL's hash. */
  anchor: string | null;
}

function pageRef(pageId: string, hash: string | undefined): PageRef {
  const m = hash ? BLOCK_HASH.exec(hash) : null;
  return { pageId: pageId.toLowerCase(), targetBlockId: m ? m[2]! : null, anchor: m ? `${m[1]}-${m[2]}` : null };
}

/** A Docs page URL on this server (`/docs/pages/<id>`, `/docs/d/<id>`, `/app/docs/<SPACE>/<id>`, `/d/<id>`,
 *  `omegastar://docs/...`) → the page it opens. */
export function pageRefOf(raw: string): PageRef | null {
  const text = raw.trim();
  const deep = DEEP_LINK.exec(text);
  if (deep) return pageRef(deep[1]!, deep[2]);
  const url = parseHttpUrl(text);
  if (!url || !isAppHost(url)) return null;
  for (const re of PAGE_PATHS) {
    const m = re.exec(url.pathname);
    if (m) return pageRef(m[1]!, url.hash);
  }
  return null;
}

/** The short URL for a page (what a page picked in the link form links to when it keeps custom text). */
export const pageUrl = (pageId: string): string => `${ownOrigin()}/docs/d/${pageId}`;

/** `{host, rest}` for the card's URL line. */
export function displayHref(href: string): { host: string; rest: string } {
  const url = parseHttpUrl(href);
  if (!url) return { host: href, rest: "" };
  const rest = `${url.pathname === "/" ? "" : url.pathname}${url.search}${url.hash}`;
  return { host: url.host.replace(/^www\./, ""), rest: safeDecode(rest) };
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
