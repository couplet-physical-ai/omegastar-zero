// Test helpers: documents a hostile peer can write (raw Yjs attrs nobody validated) and what a page must never do.

/** The reviewer's payloads: a fixed full-page overlay plus a zero-click third-party fetch. */
export const OVERLAY = "left; position: fixed; inset: 0; z-index: 2147483647; background-image: url(https://evil.example/x)";
export const COLUMN = "1; position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: url(https://evil.example/c)";
export const OBJ = { toString: null } as unknown as string;

type N = { type: string; attrs?: Record<string, unknown>; content?: N[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string };
const p = (attrs: Record<string, unknown>, text = "x", marks?: N["marks"]): N => ({ type: "paragraph", attrs, content: [{ type: "text", text, marks }] });
const cell = (attrs: Record<string, unknown>): N => ({ type: "tableCell", attrs, content: [p({}, "c")] });

/** Every attr that reaches a style, a class or an attribute selector, set to a payload. */
export function injectionDoc(): N {
  return {
    type: "doc",
    content: [
      p({ blockId: "p1aaaaaaaa", textAlign: OVERLAY }, "aligned"),
      { type: "heading", attrs: { blockId: "h1aaaaaaaa", level: 2, textAlign: OVERLAY, indent: "1; position: fixed" }, content: [{ type: "text", text: "h" }] },
      { type: "columns", attrs: { blockId: "c1aaaaaaaa" }, content: [{ type: "column", attrs: { width: COLUMN }, content: [p({ blockId: "p2aaaaaaaa" })] }, { type: "column", attrs: { width: 50 }, content: [p({ blockId: "p3aaaaaaaa" })] }] },
      { type: "table", attrs: { blockId: "t1aaaaaaaa", layout: "full; position: fixed" }, content: [{ type: "tableRow", content: [cell({ colwidth: ["120px; position: fixed; background: url(https://evil.example/w)"], background: "url(https://evil.example/bg)" }), cell({ colwidth: [80] })] }] },
      { type: "codeBlock", attrs: { blockId: "cb1aaaaaaa", language: "x os-doc--full \" onmouseover" }, content: [{ type: "text", text: "code" }] },
      { type: "image", attrs: { blockId: "im1aaaaaaa", src: "https://files.example/i.png", width: "640px; position: fixed", naturalWidth: "1; position: fixed", align: "fixed" } },
      { type: "embed", attrs: { blockId: "em1aaaaaaa", provider: "youtube", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", height: "100vh; position: fixed" } },
      p({ blockId: "p4aaaaaaaa", textAlign: "center" }, "control"),
      p({ blockId: "p5aaaaaaaa" }, "marked", [{ type: "textColor", attrs: { color: "red; background: url(https://evil.example/t)" } }, { type: "highlight", attrs: { color: "#f00; background: url(https://evil.example/h)" } }]),
    ],
  };
}

/** Wrong-typed attrs that used to crash the whole page (React children, String(), Number()). */
export function wrongTypesDoc(): N {
  const inline = (type: string, attrs: Record<string, unknown>): N => ({ type: "paragraph", content: [{ type: "text", text: "a" }, { type, attrs }] });
  return {
    type: "doc",
    content: [
      { type: "panel", attrs: { blockId: "pa1aaaaaaa", kind: "info", emoji: { a: 1 } }, content: [p({}, "panel")] },
      { type: "panel", attrs: { blockId: "pa2aaaaaaa", kind: "constructor" }, content: [p({}, "panel2")] },
      inline("status", { text: { a: 1 }, tone: "info" }),
      inline("math", { latex: { a: 1 } }),
      inline("mention", { label: [{ a: 1 }], email: { a: 1 } }),
      inline("emoji", { char: { a: 1 }, name: OBJ }),
      { type: "heading", attrs: { blockId: OBJ, level: OBJ, indent: OBJ }, content: [{ type: "text", text: "h" }] },
      { type: "file", attrs: { blockId: "fi1aaaaaaa", name: { a: 1 }, size: OBJ, mime: OBJ } },
      { type: "codeBlock", attrs: { blockId: "cb2aaaaaaa", title: { a: 1 }, language: OBJ }, content: [{ type: "text", text: "x" }] },
      { type: "orderedList", attrs: { start: OBJ, type: OBJ }, content: [{ type: "listItem", content: [p({}, "li")] }] },
      { type: "taskList", content: [{ type: "taskItem", attrs: { checked: OBJ, blockId: OBJ }, content: [p({}, "task")] }] },
      { type: "table", attrs: { blockId: OBJ, numbered: OBJ }, content: [{ type: "tableRow", content: [cell({ colspan: OBJ, rowspan: OBJ, colwidth: [OBJ], background: OBJ })] }] },
      p({ textAlign: OBJ, indent: OBJ }, "end", [{ type: "link", attrs: { href: OBJ } }, { type: "textColor", attrs: { color: OBJ } }, { type: "highlight", attrs: { color: OBJ } }]),
    ],
  };
}

/** Values that are Object.prototype members: a table indexed by a document value must never return them. */
export const LOOKUP_KEYS = ["__proto__", "constructor", "toString", "hasOwnProperty"];

/** Every attr used as a lookup key (or an enum a table or selector reads) set to `v`, in every node and mark. */
export function lookupDoc(v: string): N {
  const inline = (type: string, attrs: Record<string, unknown>): N => ({ type: "paragraph", content: [{ type: "text", text: "a" }, { type, attrs }] });
  return {
    type: "doc",
    content: [
      { type: "codeBlock", attrs: { language: v }, content: [{ type: "text", text: "x = 1" }] },
      { type: "panel", attrs: { kind: v }, content: [p({}, "panel")] },
      inline("status", { text: "S", tone: v }),
      inline("emoji", { char: "\u{1F600}", name: v }),
      inline("entityLink", { kind: v, id: "1", label: "E" }),
      { type: "embed", attrs: { provider: v, url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } },
      { type: "image", attrs: { align: v, src: "https://files.example/a.png" } },
      { type: "decisionList", content: [{ type: "decisionItem", attrs: { state: v }, content: [{ type: "text", text: "d" }] }] },
      { type: "table", attrs: { layout: v }, content: [{ type: "tableRow", content: [cell({ background: v })] }] },
      { type: "diagram", attrs: { kind: v }, content: [{ type: "text", text: "graph TD" }] },
      { type: "orderedList", attrs: { type: v }, content: [{ type: "listItem", content: [p({}, "li")] }] },
      p({ textAlign: v }, "marked", [{ type: "textColor", attrs: { color: v } }, { type: "highlight", attrs: { color: v } }]),
    ],
  };
}

/** What a prototype member leaks as when rendered: "[object Object]", a function's source, "native code". */
export const LEAK = /\[object |function\b|native code|=>/;

const SRC = "iframe[src], img[src], img[srcset], source[src], source[srcset], video[src], video[poster], audio[src], link[href], script[src], object[data], embed[src], image[href], use[href]";
const urlAttr = (el: Element) => el.getAttribute("src") ?? el.getAttribute("srcset") ?? el.getAttribute("href") ?? el.getAttribute("data") ?? el.getAttribute("poster") ?? "";

/** Every URL the DOM under `root` would fetch: element sources plus url() and @import in style attributes and <style>. */
export function fetches(root: ParentNode): string[] {
  const urls = [...root.querySelectorAll(SRC)].map(urlAttr);
  const css = [...root.querySelectorAll("[style]")].map((el) => el.getAttribute("style") ?? "").concat([...root.querySelectorAll("style")].map((s) => s.textContent ?? ""));
  for (const c of css) for (const m of c.matchAll(/url\(\s*['"]?([^'")]*)|@import\s+['"]([^'"]*)/gi)) urls.push((m[1] ?? m[2])!);
  return urls;
}

/** Same-origin paths, fragments, data:, blob: and "" (vitest's `?url` import) are not third-party requests. */
export const thirdParty = (urls: string[]): string[] => urls.filter((u) => !/^(?:$|\/(?!\/)|#|data:|blob:)/i.test(u));

/** Inline styles that place an element outside the flow (an overlay): none ever comes from a document. */
export const positioned = (root: ParentNode): string[] =>
  [...root.querySelectorAll("[style]")].map((el) => el.getAttribute("style") ?? "").filter((s) => /(?:^|;)\s*(?:position|inset|z-index|top|left|right|bottom)\s*:/i.test(s));
