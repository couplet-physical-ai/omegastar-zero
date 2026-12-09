/**
 * Allowlist sanitizer for the chat server's rendered message HTML, plus the URL rewrite to the daemon's proxy.
 * Proxied images come out as `data-src`, never `src`, so the caller loads them through the signed-in client.
 * Proxied links are marked `data-authed`.
 */

export interface RewriteOptions {
  /** The chat server's own origin; absolute URLs to it are treated like relative ones. */
  realmOrigin?: string;
  /** Maps a proxied path to a loadable URL (the API client's `url`). */
  url?: (path: string) => string;
}

const PROXIED = [
  ["/user_uploads/", "/chat/user_uploads/"],
  ["/user_avatars/", "/chat/user_avatars/"],
] as const;

const ATTRS: Record<string, readonly string[]> = {
  a: ["href", "title"],
  img: ["src", "alt", "title"],
  span: ["title", "aria-label", "data-user-id", "data-user-group-id", "data-stream-id", "role"],
  ol: ["start"],
  time: ["datetime"],
  td: [],
  th: [],
};

const TAGS = new Set([
  "a", "p", "br", "strong", "b", "em", "i", "del", "s", "u", "code", "pre", "blockquote", "ul", "ol", "li",
  "img", "span", "div", "h1", "h2", "h3", "h4", "h5", "h6", "table", "thead", "tbody", "tr", "th", "td",
  "hr", "sup", "sub", "time", "details", "summary",
]);

const DROP = new Set([
  "script", "style", "iframe", "object", "embed", "form", "input", "button", "textarea", "select",
  "svg", "math", "video", "audio", "link", "meta", "base", "frame", "frameset", "noscript", "template",
]);

const CLASS = /^(?:user-mention|user-group-mention|silent|stream|stream-topic|topic-mention|emoji|emoji-[0-9a-f-]+|message_inline_image|message_embed|codehilite|spoiler-block|spoiler-header|spoiler-content|highlight|[a-z]{1,3})$/;

/** Rewrites a URL from message HTML: uploads and avatars to the proxy, safe schemes kept, everything else dropped. */
export function rewriteUrl(raw: string, options: RewriteOptions = {}): string | null {
  const value = raw.trim();
  if (!value) return null;
  let path: string | null = null;
  if (value.startsWith("/") && !value.startsWith("//")) {
    path = value;
  } else if (options.realmOrigin && value.startsWith(`${options.realmOrigin}/`)) {
    path = value.slice(options.realmOrigin.length);
  }
  if (path !== null) {
    for (const [from, to] of PROXIED) {
      if (path.startsWith(from)) {
        const proxied = `${to}${path.slice(from.length)}`;
        return options.url ? options.url(proxied) : proxied;
      }
    }
    if (path.startsWith("/#narrow/")) return path.slice(1);
    return null;
  }
  if (value.startsWith("#narrow/")) return value;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(value)?.[1]?.toLowerCase();
  if (scheme === "http" || scheme === "https" || scheme === "mailto") return value;
  return null;
}

/** The emoji character for a chat-server emoji class like `emoji-1f44d` or `emoji-1f468-200d-1f4bb`. */
export function emojiFromClass(className: string): string | null {
  const match = /(?:^|\s)emoji-([0-9a-f]+(?:-[0-9a-f]+)*)(?:\s|$)/.exec(className);
  if (!match?.[1]) return null;
  try {
    return String.fromCodePoint(...match[1].split("-").map((hex) => Number.parseInt(hex, 16)));
  } catch {
    return null;
  }
}

function cleanClasses(value: string): string {
  return value
    .split(/\s+/)
    .filter((c) => CLASS.test(c))
    .join(" ");
}

function copyNode(source: Node, doc: Document, options: RewriteOptions): Node[] {
  if (source.nodeType === 3) return [doc.createTextNode(source.textContent ?? "")];
  if (source.nodeType !== 1) return [];
  const el = source as Element;
  const tag = el.tagName.toLowerCase();
  if (DROP.has(tag)) return [];
  const children = () => Array.from(el.childNodes).flatMap((child) => copyNode(child, doc, options));
  if (!TAGS.has(tag)) return children();

  const out = doc.createElement(tag);
  const classes = cleanClasses(el.getAttribute("class") ?? "");
  if (classes) out.setAttribute("class", classes);
  for (const name of ATTRS[tag] ?? []) {
    const value = el.getAttribute(name);
    if (value === null) continue;
    if (name === "href" || name === "src") continue;
    out.setAttribute(name, value);
  }

  if (tag === "a") {
    const href = rewriteUrl(el.getAttribute("href") ?? "", options);
    if (href) {
      out.setAttribute("href", href);
      if (href.startsWith("/chat/")) out.setAttribute("data-authed", "");
      if (!href.startsWith("#")) {
        out.setAttribute("target", "_blank");
        out.setAttribute("rel", "noopener noreferrer");
      }
    }
    const streamId = el.getAttribute("data-stream-id");
    if (streamId && /^\d+$/.test(streamId)) out.setAttribute("data-stream-id", streamId);
  }

  if (tag === "img") {
    let src = rewriteUrl(el.getAttribute("src") ?? "", options);
    const parentHref = el.parentElement?.tagName.toLowerCase() === "a" ? el.parentElement.getAttribute("href") : null;
    if ((!src || src.startsWith("#")) && parentHref) src = rewriteUrl(parentHref, options);
    if (!src || src.startsWith("#") || src.startsWith("mailto:")) return [];
    out.setAttribute(src.startsWith("/chat/") ? "data-src" : "src", src);
    out.setAttribute("loading", "lazy");
    return [out];
  }

  if (tag === "span" && /(?:^|\s)emoji(?:\s|$)/.test(el.getAttribute("class") ?? "")) {
    const char = emojiFromClass(el.getAttribute("class") ?? "");
    if (char) {
      out.appendChild(doc.createTextNode(char));
      return [out];
    }
  }

  for (const child of children()) out.appendChild(child);
  return [out];
}

/** Returns safe HTML for a message body: allowlisted tags and attributes, rewritten URLs, emoji as characters. */
export function sanitizeHtml(html: string, options: RewriteOptions = {}): string {
  const parsed = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const doc = document.implementation.createHTMLDocument("");
  const root = doc.createElement("div");
  for (const node of Array.from(parsed.body.childNodes)) {
    for (const copy of copyNode(node, doc, options)) root.appendChild(copy);
  }
  return root.innerHTML;
}

/** Plain text of rendered HTML, with emoji spans turned into characters (for one-line descriptions). */
export function htmlToText(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${sanitizeHtml(html)}</body>`, "text/html");
  return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
}

/** An avatar URL the app can load, or null to fall back to initials (external avatar services are not used). */
export function avatarUrl(raw: string | null | undefined, options: RewriteOptions = {}): string | null {
  if (!raw) return null;
  const path = rewriteUrl(raw, { realmOrigin: options.realmOrigin });
  if (!path?.startsWith("/chat/user_avatars/")) return null;
  return options.url ? options.url(path) : path;
}
