// The starters ship unmodified, with their licence, and their bodies keep the publisher's words.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";
import { type DefaultTreeAdapterMap, parseFragment } from "parse5";

import { fieldLabel, isFieldKey } from "./body.ts";
import { convertAll, mammothHtml } from "./convert.ts";
import { SIGNATURE_ROWS, partyHeadings } from "./pdf.ts";
import { KINDS, MODIFIED_NOTE, attributionRuns, attributionText, starterOf, starters } from "./starters.ts";

type Node = DefaultTreeAdapterMap["childNode"] | DefaultTreeAdapterMap["parentNode"];

const DIR = join(import.meta.dir, "starters");
const ROOT = join(import.meta.dir, "../../../../..");

const BLOCK = new Set(["p", "h1", "h2", "h3", "li", "td", "th", "tr", "table", "ol", "ul", "div"]);

/** The text of `html` as a reader sees it: text nodes in order, a break between blocks. */
function textOf(html: string, swap: (element: DefaultTreeAdapterMap["element"]) => string | null = () => null): string {
  let out = "";
  const walk = (node: Node) => {
    if ("tagName" in node) {
      const swapped = swap(node);
      if (swapped !== null) {
        out += ` ${swapped} `;
        return;
      }
      if (BLOCK.has(node.tagName)) out += " ";
    } else if (node.nodeName === "#text" && "value" in node) {
      out += node.value;
      return;
    }
    if ("childNodes" in node) for (const child of node.childNodes) walk(child);
    if ("tagName" in node && BLOCK.has(node.tagName)) out += " ";
  };
  walk(parseFragment(html));
  return out;
}

/** Words and punctuation marks, one token each: spacing between them does not count. */
function tokens(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [];
}

describe("starters", () => {
  test("each starter ships its publisher files unmodified, as its manifest says", () => {
    expect(starters().map((s) => s.kind)).toEqual(["nda", "mnda"]);
    for (const starter of starters()) {
      const m = starter.manifest;
      expect(m.kind).toBe(starter.kind);
      expect(m.license).toBe("CC BY 4.0");
      expect(m.license_url).toBe("https://creativecommons.org/licenses/by/4.0/");
      expect(m.source_url.startsWith("https://commonpaper.com/")).toBe(true);
      expect(m.files.length > 0).toBe(true);
      for (const file of m.files) {
        const bytes = readFileSync(join(DIR, file.name));
        expect([file.name, createHash("sha256").update(bytes).digest("hex")]).toEqual([file.name, file.sha256]);
      }
      expect(m.files.some((f) => f.role === "original")).toBe(true);
    }
    // The publisher's two files of the mutual NDA, PDF and DOCX, are both shipped.
    expect(starterOf("mnda").manifest.files.map((f) => f.name)).toEqual(["nda-mutual.pdf", "nda-mutual.docx"]);
    expect(starterOf("nda").manifest.files.map((f) => f.name)).toEqual(["nda-one-way.docx"]);
  });

  test("the shipped bodies are what mammoth makes of the shipped files today", async () => {
    const made = await convertAll(false);
    for (const starter of starters()) {
      expect(made.get(starter.manifest.body)).toBe(starter.html);
      const file = readFileSync(join(DIR, starter.manifest.body), "utf8");
      expect(file.trim()).toBe(starter.html);
    }
  });

  test("the words are the publisher's, unchanged", async () => {
    for (const kind of KINDS) {
      const starter = starterOf(kind);
      const raw = textOf(await mammothHtml(starter.manifest));
      // Back to the publisher's text: each field is the blank it replaced, the signature block the table it draws.
      const blanks = new Map(starter.manifest.fields.map((f) => [f.field, f.text]));
      const table = [...partyHeadings(kind), ...SIGNATURE_ROWS.flatMap((row) => (row.note === null ? [row.label] : [row.label, row.note]))];
      const body = textOf(starter.html, (element) => {
        const field = element.attrs.find((a) => a.name === "data-field")?.value;
        if (field !== undefined) return isFieldKey(field) ? (blanks.get(field) ?? fieldLabel(field)) : field;
        if (element.attrs.some((a) => a.name === "data-signatures")) return table.join(" ");
        return null;
      });
      expect(tokens(body)).toEqual(tokens(raw));
      expect(tokens(raw).length > 1000).toBe(true);
    }
  });

  test("cover page blanks became the fields they stand for, the other blanks stay", () => {
    const nda = starterOf("nda").html;
    expect(nda).toContain('<p><strong>Discloser</strong></p></td><td><p><span data-field="our_company">');
    expect(nda).toContain('<p><strong>Effective Date</strong></p></td><td><p><span data-field="effective_date">');
    expect(nda).toContain("[fill in state]");
    const mnda = starterOf("mnda").html;
    expect(mnda).toContain('<p><strong>Effective Date</strong></p></td><td><p><span data-field="effective_date">');
    expect(mnda).toContain("[Evaluating whether to enter into a business relationship with the other party.]");
    for (const html of [nda, mnda]) {
      expect(html.match(/data-signatures/gu)?.length).toBe(1);
      expect(html).toContain('<div data-signatures=""></div><div data-page-break=""></div><ol>');
    }
  });

  test("the attribution follows the licence, and says when the wording was changed", () => {
    const m = starterOf("mnda").manifest;
    expect(attributionText(m, false)).toBe(
      "Common Paper Mutual Non-Disclosure Agreement (Version 1.0) free to use under CC BY 4.0.",
    );
    expect(attributionText(m, true)).toBe(`${attributionText(m, false)} ${MODIFIED_NOTE}`);
    expect(attributionRuns(m, false)).toEqual([
      { text: "Common Paper Mutual Non-Disclosure Agreement (", link: null },
      { text: "Version 1.0", link: "https://commonpaper.com/standards/mutual-nda/1.0" },
      { text: ") free to use under ", link: null },
      { text: "CC BY 4.0", link: "https://creativecommons.org/licenses/by/4.0/" },
      { text: ".", link: null },
    ]);
    expect(attributionText(starterOf("nda").manifest, false)).toBe(
      "Common Paper One-Way Non-Disclosure Agreement free to use under CC BY 4.0.",
    );
  });

  test("NOTICE names each starter and its licence", () => {
    const notice = readFileSync(join(ROOT, "NOTICE"), "utf8");
    for (const starter of starters()) {
      expect(notice).toContain(starter.manifest.attribution);
      expect(notice).toContain(starter.manifest.source_url);
    }
    expect(notice).toContain("https://creativecommons.org/licenses/by/4.0/");
  });
});
