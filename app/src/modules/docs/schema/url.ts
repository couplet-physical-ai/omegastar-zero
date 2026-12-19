// URL scheme check for url attrs (same rule as docmodel's sanitizer). No ProseMirror: static paint uses it.
const SAME_ORIGIN = /^(?:\/(?![/\\])|#)/;

/** Never anywhere in a URL: C0/C1 controls, DEL, every whitespace, backslash (listed, so the server's docmodel matches). */
// oxlint-disable-next-line eslint/no-control-regex -- control characters are what it rejects
const FORBIDDEN = /[\u0000-\u0020\u007f-\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff\\]/;

/** Schemes whose authority a browser finds after any number of slashes ("https:u@h" is user "u" at host "h"). */
const SPECIAL = new Set(["http", "https", "ws", "wss", "ftp", "file"]);

/** The authority as a browser parses it, or null when the URL has none (mailto:, tel:, "omegastar:x"). */
export function authorityOf(scheme: string, rest: string): string | null {
  const m = SPECIAL.has(scheme) ? /^\/*([^/?#]*)/.exec(rest) : /^\/\/([^/?#]*)/.exec(rest);
  return m ? m[1]! : null;
}

/** No FORBIDDEN character; then an allowed scheme and no userinfo in the parsed authority, or (relative) a
 * same-origin path or fragment. Nothing is trimmed or repaired. Shared cases: url-cases.json (docmodel runs it). */
export function urlAllowed(value: string, schemes: string[], relative = false): boolean {
  if (FORBIDDEN.test(value)) return false;
  if (relative && SAME_ORIGIN.test(value)) return true;
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(value);
  const scheme = m?.[1]!.toLowerCase();
  if (!m || !scheme || !schemes.includes(scheme)) return false;
  return !authorityOf(scheme, value.slice(m[0].length))?.includes("@");
}

/** Readers (pasted or imported HTML, Markdown, the link form) trim surrounding ASCII whitespace and U+00A0 before the
 * check; a stored value is never trimmed (url-cases.json `readerTrimmed`; docmodel's readers do the same). */
export const htmlTrim = (s: string) => s.replace(/^[\t\n\f\r \u00a0]+|[\t\n\f\r \u00a0]+$/g, "");

/** The link mark's schemes (schema.json `link.href`; schema.test checks they agree). */
export const LINK_SCHEMES = ["http", "https", "mailto", "tel", "omegastar"];

/** The one rule for link hrefs (typed, pasted, autolinked, programmatic, rendered): no trimming, no repair. */
export const linkAllowed = (href: unknown): href is string => typeof href === "string" && href.length <= 2048 && urlAllowed(href, LINK_SCHEMES, true);
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
