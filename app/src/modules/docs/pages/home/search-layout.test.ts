import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./views.css", import.meta.url), "utf8");
const app = readFileSync(new URL("../../../../styles.css", import.meta.url), "utf8");

/** The text of every multi-line block that starts with `head`, each up to the next top-level rule after it. */
function blocks(text: string, head: string): string {
  const out: string[] = [];
  for (let start = text.indexOf(`${head}\n`); start !== -1; start = text.indexOf(`${head}\n`, start + 1)) {
    const end = text.indexOf("\n}", start);
    out.push(text.slice(start, end === -1 ? undefined : end));
  }
  return out.join("\n");
}

/** The declarations of the first rule for `selector` in `text`. */
function rule(text: string, selector: string): string {
  const start = text.indexOf(`${selector} {`);
  return start === -1 ? "" : text.slice(start, text.indexOf("}", start));
}

describe("docs search filters layout", () => {
  it("sizes the Updated select by its longest option instead of a fixed cap", () => {
    expect(rule(css, "\n.dv-filters > select.field")).toContain("flex: none;");
    // No rule caps the select at a pixel width, which cut "Updated any time" once phones set it in 16px.
    expect(css).not.toMatch(/\.dv-filters > select\.field[^{]*\{[^}]*width:\s*\d+px/);
  });

  it("on narrow screens lets the select grow with no width cap", () => {
    const narrow = blocks(css, "@container (max-width: 560px) {");
    const filters = rule(narrow, ".dv-filters > *, .dv-filters > select.field, .dv-filters .dv-f-label, .dv-filters .dv-f-author");
    expect(filters).toContain("width: auto;");
    expect(filters).toContain("max-width: none;");
  });

  it("phones set selects in 16px, the size the select is measured at", () => {
    const phones = blocks(app, "@media (max-width: 640px), (pointer: coarse) {");
    expect(phones).toMatch(/select\s*\{\s*font-size: 16px !important;/);
  });
});
