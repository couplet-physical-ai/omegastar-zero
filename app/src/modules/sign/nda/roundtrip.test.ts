// @vitest-environment happy-dom
// The editor holds the shipped starters whole: what it writes back has the same blocks, fields, links and words.
import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vitest";

import mutual from "../../../../../server/src/modules/sign/nda/starters/nda-mutual.html?raw";
import oneWay from "../../../../../server/src/modules/sign/nda/starters/nda-one-way.html?raw";
import { EXTENSIONS } from "./editor";

const KEEP = new Set(["data-field", "data-signatures", "data-page-break", "href"]);

/** Tags, the attributes the NDA API reads, and text; nothing an editor adds for its own display. */
function shape(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  const walk = (node: Node): string => {
    if (node.nodeType === 3) return (node.textContent ?? "").replace(/\s+/g, " ");
    if (!(node instanceof Element)) return "";
    const tag = node.tagName.toLowerCase();
    if (tag === "colgroup") return "";
    if (node.hasAttribute("data-field")) return `{${node.getAttribute("data-field")}}`;
    if (node.hasAttribute("data-signatures")) return "{signatures}";
    if (node.hasAttribute("data-page-break")) return "{page-break}";
    const attrs = [...node.attributes]
      .filter((a) => KEEP.has(a.name) || (a.name === "colspan" && a.value !== "1"))
      .map((a) => ` ${a.name}="${a.value}"`)
      .join("");
    return `<${tag}${attrs}>${[...node.childNodes].map(walk).join("")}</${tag}>`;
  };
  return [...doc.body.childNodes].map(walk).join("");
}

describe("the starters in the editor", () => {
  for (const [name, html] of [
    ["mutual", mutual.trim()],
    ["one-way", oneWay.trim()],
  ] as const) {
    it(`keeps the ${name} starter as it is`, () => {
      const editor = new Editor({ extensions: EXTENSIONS, content: html });
      const out = editor.getHTML();
      editor.destroy();
      expect(shape(out)).toBe(shape(html));
      expect(out.match(/data-field="/g)?.length).toBe(html.match(/data-field="/g)?.length);
      expect(out).toContain("data-signatures");
      expect(out).toContain("data-page-break");
    });
  }
});
