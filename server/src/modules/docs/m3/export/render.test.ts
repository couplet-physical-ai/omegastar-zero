import { describe, expect, test } from "bun:test";

import { NIL_UUID as NIL, uuidFromU128 } from "../../../../core/index.ts";
import { Page, Source, escape, oneLine, page, slug } from "./render.ts";

function source(damage: unknown): Source {
  const content = {
    type: "doc",
    content: [
      { type: "paragraph", attrs: { blockId: "para-one" }, content: [{ type: "text", text: "Body <b>" }] },
    ],
  };
  return Source.new(NIL, "Plan <x>\n", "wide", content, damage);
}

describe("render", () => {
  test("markdown has a title and no block ids", () => {
    const text = page(Page.Markdown, source({ blocks: [] }), {});
    expect(text.startsWith("# Plan <x>\n\nBody")).toBe(true);
    expect(text.includes("b:para-one")).toBe(false);
    expect(text.includes("stops at the page limits")).toBe(false);
    expect(text.endsWith("\n")).toBe(true);
    const cut = page(Page.Markdown, source({ cut: "elements" }), {});
    expect(
      cut.endsWith(
        "> **This export stops at the page limits.** The rest of the page is in Docs; open the page to read it.\n",
      ),
    ).toBe(true);
  });

  test("html is standalone with an escaped heading and print rules only for print", () => {
    const html = page(Page.Html, source({ blocks: [] }), {});
    expect(html).toContain('<h1 class="os-export-title">Plan &lt;x&gt;</h1>');
    expect(html).toContain("os-export-title{");
    expect(html.includes("@page")).toBe(false);
    expect(html.includes('export-cut"><strong>')).toBe(false);
    expect(html).toContain("os-doc--wide");
    const print = page(Page.Print, source({ cut: "elements" }), {});
    expect(print).toContain("@page{");
    const marker = print.indexOf('<p class="export-cut"><strong>');
    expect(marker).toBeGreaterThanOrEqual(0);
    expect(marker).toBeLessThan(print.lastIndexOf("</body>"));
    expect(print.indexOf("<h1 class")).toBeGreaterThan(print.indexOf("<body>"));
    expect(print.indexOf("@page")).toBeLessThan(print.indexOf("</head>"));
  });

  test("slugs escapes and titles", () => {
    expect(slug("Hello, World! 2026")).toBe("hello-world-2026");
    expect(slug("  Ünïcode — Straße ")).toBe("ünïcode-straße");
    expect(slug("!!!")).toBe("page");
    expect([...slug("a".repeat(80))].length).toBe(60);
    expect(slug(`${"a".repeat(59)} b`)).toBe("a".repeat(59));
    expect(escape("<a href=\"x\">'&'</a>")).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
    expect(oneLine(" \n\t ")).toBe("Untitled");
    expect(oneLine("a\nb")).toBe("a b");
    expect(Page.ext(Page.Print)).toBe("print.html");
    expect(Page.contentType(Page.Markdown)).toBe("text/markdown; charset=utf-8");
    expect(Page.contentType(Page.Html)).toBe("text/html; charset=utf-8");
  });

  test("html keeps the width title and linked page titles", () => {
    const linked = uuidFromU128(9n);
    const content = {
      type: "doc",
      content: [
        { type: "paragraph", attrs: { blockId: "para-one" }, content: [{ type: "pageLink", attrs: { pageId: linked } }] },
      ],
    };
    const titles: Record<string, unknown> = { [linked]: "Pump runbook" };
    for (const [width, cls] of [
      ["wide", "wide"],
      ["full", "full"],
      ["narrow", "narrow"],
      ["odd", "narrow"],
    ] as const) {
      const src = Source.new(NIL, "T & co", width, structuredClone(content), {});
      const html = page(Page.Html, src, titles);
      expect(html).toContain(`<div class="os-doc os-doc--${cls}`);
      expect(html).toContain("<title>T &amp; co</title>");
      expect(html).toContain("Pump runbook");
      expect(page(Page.Markdown, src, titles)).toContain("Pump runbook");
    }
  });
});
