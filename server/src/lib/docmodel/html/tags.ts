// Element tables for the copy of parse5's tree: void elements, the ones dropped with their subtrees.

/** Elements without content or end tag. */
const VOID: readonly string[] = [
  "area", "base", "basefont", "bgsound", "br", "col", "embed", "frame", "hr", "image", "img",
  "input", "keygen", "link", "meta", "param", "source", "track", "wbr",
];

/** Void elements that carry nothing for a document. */
const IGNORED_VOID: readonly string[] = [
  "area", "base", "basefont", "bgsound", "embed", "frame", "keygen", "link", "meta", "param",
  "source", "track", "wbr",
];

/** Elements dropped with their whole subtree (the raw-text ones with their text; `xmp` and `plaintext` stay). */
const DROPPED: readonly string[] = [
  "applet", "audio", "button", "canvas", "datalist", "frameset", "iframe", "math", "meter", "noembed",
  "noframes", "noscript", "object", "output", "progress", "script", "select", "style", "svg", "template",
  "textarea", "title", "video",
];

export function isVoid(name: string): boolean {
  return VOID.includes(name);
}

export function isIgnoredVoid(name: string): boolean {
  return IGNORED_VOID.includes(name);
}

export function isDropped(name: string): boolean {
  return DROPPED.includes(name);
}

/** `textAlign` → `text-align`: the `data-*` name of a node attr. */
export function kebab(name: string): string {
  const out: string[] = [];
  for (const c of name) {
    const n = c.charCodeAt(0);
    if (n >= 0x41 && n <= 0x5a) {
      out.push("-");
      out.push(String.fromCharCode(n + 0x20));
    } else {
      out.push(c);
    }
  }
  return out.join("");
}
