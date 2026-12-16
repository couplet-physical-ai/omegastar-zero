// Defence in depth behind mermaid's strict mode: a diagram from a doc never navigates and never fetches.
const SVG_NS = "http://www.w3.org/2000/svg";
const REMOTE_URL = /url\(\s*(?!['"]?#)[^)]*\)?/gi;
const IMPORT = /@import[^;]*;?/gi;
const IMAGE_SET = /image-set\([^)]*\)?/gi;

/** CSS that can load nothing: no @import, image-set or url() other than a local `#id`; escapes go first, since
 * `u\72l(` is url( to a browser. */
export const inertCss = (css: string): string => css.replace(/\\/g, "").replace(IMPORT, "").replace(IMAGE_SET, "none").replace(REMOTE_URL, "none");

const isLink = (a: Attr) => a.localName === "href" || a.localName === "src";

function cleanAttr(el: Element, a: Attr): void {
  if (a.localName.startsWith("on") || a.localName === "target" || (isLink(a) && !a.value.startsWith("#"))) el.removeAttributeNode(a);
  else if (a.value.includes("(")) a.value = inertCss(a.value);
}

/** Links become plain groups: same children and transform, nothing to click. */
function unlink(a: Element): void {
  const g = a.ownerDocument.createElementNS(SVG_NS, "g");
  for (const at of Array.from(a.attributes)) g.setAttribute(at.name, at.value);
  g.append(...Array.from(a.childNodes));
  a.replaceWith(g);
}

/** The SVG with links, remote references, event attributes and fetching CSS removed (inert parse: loads nothing). */
export function inertSvg(svg: string): string {
  const body = new DOMParser().parseFromString(svg, "text/html").body;
  for (const el of Array.from(body.querySelectorAll("*"))) for (const a of Array.from(el.attributes)) cleanAttr(el, a);
  for (const style of Array.from(body.querySelectorAll("style"))) style.textContent = inertCss(style.textContent ?? "");
  for (const a of Array.from(body.querySelectorAll("a"))) unlink(a);
  return body.innerHTML;
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
