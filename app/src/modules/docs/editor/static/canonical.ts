// The canonical form of static doc HTML: what the content stylesheets select on and what carries meaning, with
// editor internals and chrome removed. DocStatic and the server's to_html must agree on it (see contract/docs/schema/CANONICAL.md).

/** Attributes that are editor/React leakage (meaningless for layout and content). */
export const DROP_ATTRS = new Set([
  "as", "contenteditable", "spellcheck", "translate", "draggable", "data-static",
  "data-node-view-wrapper", "data-node-view-content", "data-node-view-content-react",
]);
/** Classes that are Tiptap/ProseMirror internals; content rules key on `os-*` classes instead. */
export const DROP_CLASSES = new Set(["react-renderer", "tiptap", "ProseMirror"]);
/** Elements removed with their subtree: hack nodes, icon bodies, action buttons. */
export const DROP_ELEMENTS = ["img.ProseMirror-separator", "svg", ".os-code-actions > button"];
/** Style properties that are editor internals (the stylesheet sets white-space for content). */
const DROP_STYLES = new Set(["white-space"]);

const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

const escText = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const escAttr = (s: string) => escText(s).replace(/"/g, "&quot;");

function canonicalStyle(css: string): string {
  return css
    .split(";")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => {
      const i = d.indexOf(":");
      return [d.slice(0, i).trim().toLowerCase(), d.slice(i + 1).trim().replace(/\s+/g, " ")] as const;
    })
    .filter(([k]) => k && !DROP_STYLES.has(k))
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}: ${v}`)
    .join("; ");
}

function canonicalAttr(name: string, value: string): string | null {
  if (DROP_ATTRS.has(name)) return null;
  if (name === "class") {
    const cls = value.split(/\s+/).filter((c) => c && !DROP_CLASSES.has(c)).toSorted();
    return cls.length ? cls.join(" ") : null;
  }
  if (name === "style") return canonicalStyle(value) || null;
  return value;
}

function serialize(node: Node): string {
  if (node.nodeType === 3) return escText(node.textContent ?? "");
  if (node.nodeType !== 1) return "";
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  const attrs = [...el.attributes]
    .map((a) => [a.name.toLowerCase(), canonicalAttr(a.name.toLowerCase(), a.value)] as const)
    .filter((a): a is readonly [string, string] => a[1] !== null)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
    .join("");
  if (VOID.has(tag)) return `<${tag}${attrs}>`;
  return `<${tag}${attrs}>${[...el.childNodes].map(serialize).join("")}</${tag}>`;
}

/** Canonical HTML of a static doc render: attributes and classes sorted, styles normalized, internals dropped. */
export function canonicalize(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  for (const sel of DROP_ELEMENTS) doc.body.querySelectorAll(sel).forEach((el) => el.remove());
  return [...doc.body.childNodes].map(serialize).join("");
}
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
