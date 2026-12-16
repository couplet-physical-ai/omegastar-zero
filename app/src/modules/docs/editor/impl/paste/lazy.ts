// The paste kit (clean.ts, marked, DOMPurify) loads on first editor focus, so paste and insertContent find it ready.
type Kit = typeof import("./kit");

let mod: Kit | null = null;
let pending: Promise<Kit> | null = null;

export const kitReady = (): Kit | null => mod;

export function loadKit(): Promise<Kit> {
  pending ??= import("./kit").then((m) => (mod = m));
  return pending;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Elements whose content is not reader text: they go whole, contents included, on every paste path. */
const NOT_TEXT = new Set([
  "meta", "style", "script", "link", "title", "head", "o:p", "xml", "template", "noscript", "iframe", "object",
  "embed", "svg", "math", "canvas", "video", "audio", "input", "colgroup",
]);
const HIDDEN_STYLE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|mso-hide\s*:\s*all)/i;

/** Hidden in the source (Word's mso-hide, clipboard helpers marked aria-hidden): never reader text. */
export const isHidden = (el: Element): boolean =>
  el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true" || HIDDEN_STYLE.test(el.getAttribute("style") ?? "");

export const isNotText = (el: Element): boolean => NOT_TEXT.has(el.nodeName.toLowerCase()) || isHidden(el);

/** A list box is the option a reader saw (the selected one, else the first), as plain text. */
export const chosenOption = (select: Element): string => (select.querySelector("option[selected]") ?? select.querySelector("option"))?.textContent ?? "";

/** Our own clipboard (a ProseMirror slice, any editor's): its own parse rules and the attr guard take it, minus
 * what is never reader text. A page can fake data-pm-slice, so this pass is never skipped. */
export function ownHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of Array.from(doc.body.querySelectorAll("*"))) if (isNotText(el)) el.remove();
  return doc.body.innerHTML;
}

/** Pasted/dropped HTML before the kit arrives: its reader text only (inert parse, nothing kept but characters). */
export function htmlAsText(html: string): string {
  const body = new DOMParser().parseFromString(html, "text/html").body;
  for (const el of Array.from(body.querySelectorAll("*"))) if (isNotText(el)) el.remove();
  for (const el of Array.from(body.querySelectorAll("select"))) el.replaceWith(chosenOption(el));
  const text = body.textContent ?? "";
  return text.split(/\n{2,}/).map((p) => `<p>${esc(p)}</p>`).join("");
}
