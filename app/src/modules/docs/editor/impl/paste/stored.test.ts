// @vitest-environment jsdom
// url-cases.json `stored` rows: what every way of making a link stores (markdown, pasted HTML, typed, the link
// form). docmodel's markdown reader stores the same; an IDN host is never percent-encoded.
import "../../testing/setup";
import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { buildExtensions } from "../extensions";
import { loadKit } from "./lazy";
import { linkifySegments } from "./linkify";
import { normalizeHref } from "../features/format/links/url";
import cases from "../../../../../../../contract/docs/schema/url-cases.json";

const rows = (cases as { value: string; stored?: string | null; note: string }[]).filter((c) => c.stored !== undefined);

describe("stored link values", () => {
  it("has the rows", () => expect(rows.length).toBeGreaterThanOrEqual(7));

  it.each(rows)("$note", async ({ value, stored }) => {
    const kit = await loadKit();
    const el = document.createElement("div");
    const editor = new Editor({ element: el, extensions: buildExtensions() });
    const hrefs = (html: string) => {
      editor.commands.setContent(html, { errorOnInvalidContent: false } as never);
      const out: string[] = [];
      editor.state.doc.descendants((n) => void n.marks.forEach((m) => m.type.name === "link" && out.push(String(m.attrs.href))));
      return out;
    };
    const md = (src: string) => hrefs(kit.cleanPastedHtml(kit.markdownToSafeHtml(src)));
    const attr = value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    // Markdown decodes entity references (CommonMark) and has no form for < > inside <…>; a typed URL ends at a
    // quote or a space, and <v> with a space is no autolink.
    const mdOk = !/&\w+;|[<>]/.test(value);
    const spaced = /[\s\u0085]/.test(value);
    const typed = /["'<>()]/.test(value) || stored === null || /[^\S\u00a0]|\u0085/.test(value) ? null : linkifySegments(`see ${value} now`).find((s) => s.kind === "url");
    const got = {
      ...(mdOk ? { markdownAngle: md(`[x](<${value}>)`), markdownBare: md(`[x](${value})`) } : {}),
      ...(mdOk && !spaced ? { markdownAutolink: md(`<${value}>`) } : {}),
      ...(mdOk && stored?.startsWith("https") ? { image: kit.cleanPastedHtml(kit.markdownToSafeHtml(`![x](<${value}>)`)).includes(`data-src="${attr.trim()}"`) } : {}),
      pastedHtml: hrefs(kit.cleanPastedHtml(`<a href="${attr}">x</a>`)),
      ...(typed !== null ? { typed: typed?.kind === "url" ? typed.href : null } : {}),
      form: normalizeHref(value),
      text: hrefs(kit.cleanPastedHtml(kit.markdownToSafeHtml(`[x](${value})`))) && editor.state.doc.textContent,
    };
    const links = stored === null ? [] : [stored];
    const want = Object.fromEntries(Object.keys(got).map((k) => [k, k === "text" ? "x" : k.startsWith("markdown") || k === "pastedHtml" ? links : k === "image" ? true : stored]));
    expect(got).toEqual(want);
    editor.destroy();
  });
});

// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
