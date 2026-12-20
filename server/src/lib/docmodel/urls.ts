// URL helpers: scheme detection (the editor's scheme regex; the full rule is `attrs.urlAllowed`), hosts, embed
// providers. Hosts and paths are read by the WHATWG URL parser, the one browsers use.
import { domainToUnicode } from "node:url";
import type { JsonObject } from "./json.ts";
import { isAlphanumeric, isAsciiWhitespace, toAsciiLowercase, trim } from "./rs.ts";

/** What a format read (markdown, HTML) refused instead of failing: counted, never silent. */
export class ReadNotes {
  /** Each URL a reader refused (link, image, embed, link card), as checked, in reading order. */
  refusedUrls: string[];

  constructor(refusedUrls: string[] = []) {
    this.refusedUrls = refusedUrls;
  }

  static default(): ReadNotes {
    return new ReadNotes();
  }

  eq(o: ReadNotes): boolean {
    return this.refusedUrls.length === o.refusedUrls.length && this.refusedUrls.every((u, i) => u === o.refusedUrls[i]);
  }

  toJSON(): JsonObject {
    return { refused_urls: [...this.refusedUrls] };
  }
}

function isPasteTrim(c: string): boolean {
  return isAsciiWhitespace(c) || c === "\u00a0";
}

/**
 * Trim surrounding ASCII whitespace and U+00A0 before format readers check a URL. Store the remaining text as written.
 * Do not percent-encode it. The URL rule decides whether it is allowed.
 */
export function asWritten(raw: string): string {
  let i = 0;
  let j = raw.length;
  while (i < j && isPasteTrim(raw.charAt(i))) i++;
  while (j > i && isPasteTrim(raw.charAt(j - 1))) j--;
  return raw.slice(i, j);
}

/** `asWritten` (pasted HTML callers; one trim for every reader). */
export function asWrittenPasted(raw: string): string {
  return asWritten(raw);
}

/** Placeholder and note texts are capped at this many characters. */
export const PLACEHOLDER_MAX = 200;

/**
 * What a refused URL may show of itself: `scheme://host` for a web URL, else `scheme:`; never its userinfo,
 * port, path, query, fragment or payload (`data:`, `blob:`, `javascript:`).
 */
export function target(url: string): string {
  const sc = scheme(url);
  if (sc === undefined) return "(no scheme)";
  const h = safeHost(url, sc);
  return h === undefined ? `${sc}:` : `${sc}://${h}`;
}

/** The host of an http(s), ftp or omegastar URL without userinfo and port, when it is a plain host name. */
function safeHost(url: string, sc: string): string | undefined {
  if (!(sc === "http" || sc === "https" || sc === "ftp" || sc === "omegastar")) return undefined;
  const name = readUrl(url)?.host;
  if (name === undefined) return undefined;
  const chars = Array.from(name);
  const plain = chars.every((c) => isAlphanumeric(c) || c === "." || c === "-");
  return plain && chars.length <= 100 ? name : undefined;
}

/** The text a refused image leaves without alt text: `Image from host.example (link removed)`. */
export function removedImage(url: string): string {
  const sc = scheme(url);
  const h = sc === undefined ? undefined : safeHost(url, sc);
  return cap(h === undefined ? "Image (link removed)" : `Image from ${h} (link removed)`);
}

/** The text a refused card or embed leaves without a title: `Link to host.example (removed)`. */
export function removedLink(url: string): string {
  const sc = scheme(url);
  const h = sc === undefined ? undefined : safeHost(url, sc);
  return cap(h === undefined ? "Link (removed)" : `Link to ${h} (removed)`);
}

/** `s` cut to `PLACEHOLDER_MAX` characters. */
export function cap(s: string): string {
  const cs = Array.from(s);
  return cs.length <= PLACEHOLDER_MAX ? s : cs.slice(0, PLACEHOLDER_MAX).join("");
}

/** A visible title that may stand for a refused URL: not empty, and not the URL (or any URL) itself. */
export function safeTitle(title: string, url: string): string | undefined {
  const t = trim(title);
  const urlLike = t.includes(url) || scheme(t) !== undefined || t.includes("://");
  return t !== "" && !urlLike ? cap(t) : undefined;
}

/** Embed providers and how a URL proves it belongs to one: (provider, host, path prefix). */
export const EMBED_HOSTS: readonly (readonly [string, string, string])[] = [
  ["youtube", "youtube.com", ""],
  ["youtube", "youtu.be", ""],
  ["youtube", "youtube-nocookie.com", ""],
  ["loom", "loom.com", ""],
  ["gdocs", "docs.google.com", "/document/"],
  ["gsheets", "docs.google.com", "/spreadsheets/"],
  ["gslides", "docs.google.com", "/presentation/"],
  ["gdrive", "drive.google.com", ""],
  ["figma", "figma.com", ""],
  ["canvas", "omz.example.com", "/c/"],
  ["canvas", "omz.example.com", "/app/canvas"],
];

/** The lowercased scheme when the URL starts with `[a-z][a-z0-9+.-]*:` (JS `/^([a-z][a-z0-9+.-]*):/i`). */
export function scheme(url: string): string | undefined {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):/u.exec(url);
  return m === null ? undefined : toAsciiLowercase(m[1]!);
}

/** A URL as the WHATWG parser read it, and where its authority and host are written (UTF-16 offsets). */
export interface ReadUrl {
  /** What the parser read. */
  url: URL;
  /** The host as written, ASCII lower-cased: the parser's host, or an IDN's Unicode form. */
  host: string;
  /** Where the authority starts, right after `scheme://`. */
  start: number;
  /** Where the host starts: after the authority's last `@` (userinfo), else at `start`. */
  hostStart: number;
  /** Where the host ends: before a `:digits` port, else at `end`. */
  hostEnd: number;
  /** Where the authority ends: its first `/`, `?` or `#`, else the end of the text. */
  end: number;
}

/**
 * Parse `raw` with the WHATWG `URL.parse`. Require `scheme://` at the start, in any ASCII case.
 * The written host must match the parsed hostname ignoring ASCII case or match its Unicode IDN form.
 *
 * The authority ends at the first `/`, `?` or `#`. The host follows the last `@` and ends before a `:digits` port.
 * WHATWG parsing trims tabs, newlines and outer spaces. It treats `\` as `/`, accepts `http:` without `//`, decodes
 * percent escapes and full-width forms, and rewrites IPv4 shorthands. This helper rejects altered host text.
 */
export function readUrl(raw: string): ReadUrl | undefined {
  const url = URL.parse(raw);
  if (url === null || url.hostname === "") return undefined;
  const start = url.protocol.length + 2;
  if (toAsciiLowercase(raw.slice(0, start)) !== `${url.protocol}//`) return undefined;
  const cut = raw.slice(start).search(/[/?#]/u);
  const end = cut < 0 ? raw.length : start + cut;
  const authority = raw.slice(start, end);
  // The parser ends a web URL's authority at `\`; `host` reads past it, `safeHost` stops there too.
  if (authority.includes("\\")) return undefined;
  const hostStart = start + authority.lastIndexOf("@") + 1;
  const hostEnd = end - (/:[0-9]*$/u.exec(raw.slice(hostStart, end))?.[0].length ?? 0);
  const written = toAsciiLowercase(raw.slice(hostStart, hostEnd));
  const parsed = toAsciiLowercase(url.hostname);
  const same = written !== "" && (written === parsed || written === domainToUnicode(parsed));
  return same ? { url, host: written, start, hostStart, hostEnd, end } : undefined;
}

/** The lowercased host of an absolute `scheme://host/...` URL (no userinfo allowed). */
export function host(url: string): string | undefined {
  const read = readUrl(url);
  return read !== undefined && read.hostStart === read.start ? read.host : undefined;
}

/** The host without `www.` as views show it (the editor's `hostOf`); the URL itself when it has no host. */
export function site(url: string): string {
  const h = host(url);
  if (h === undefined) return url;
  return h.startsWith("www.") ? h.slice(4) : h;
}

/**
 * Returns the embed provider for an allow-listed host on HTTPS. The path prefix must match both written and parsed
 * paths. The parsed path resolves dot segments and treats `\` as `/`.
 */
export function embedProvider(url: string): string | undefined {
  const read = readUrl(url);
  if (read === undefined || read.url.protocol !== "https:" || read.hostStart !== read.start) return undefined;
  const h = read.host;
  const written = url.slice(read.end).split(/[?#]/u, 1)[0]!;
  const hit = EMBED_HOSTS.find(
    ([, hh, prefix]) =>
      (h === hh || h.endsWith(`.${hh}`)) && written.startsWith(prefix) && read.url.pathname.startsWith(prefix),
  );
  return hit?.[0];
}
