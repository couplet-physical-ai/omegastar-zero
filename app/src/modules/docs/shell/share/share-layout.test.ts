import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./share.css", import.meta.url), "utf8");

/** The text of the `@media (max-width: <px>px)` block, up to the next top-level rule after it. */
function media(px: number): string {
  const start = css.indexOf(`@media (max-width: ${px}px) {`);
  if (start === -1) return "";
  const end = css.indexOf("\n}", start);
  return css.slice(start, end === -1 ? undefined : end);
}

/** The declarations of the first rule for `selector` in `text`. */
function rule(text: string, selector: string): string {
  const start = text.indexOf(`${selector} {`);
  return start === -1 ? "" : text.slice(start, text.indexOf("}", start));
}

describe("share dialog layout", () => {
  it("sizes a level select by its longest option instead of a fixed width that cut names or levels", () => {
    expect(rule(css, "\n.dx-level")).toContain("width: auto;");
    expect(css).not.toMatch(/\.dx-grant \.dx-level[^{]*\{[^}]*width:\s*\d+px/);
  });

  it("on phones shows a grant's whole name on its own line, with the level and remove button under it", () => {
    const phone = media(640);
    expect(rule(phone, ".dx-grant-name")).toContain("white-space: normal;");
    expect(rule(phone, ".dx-grant-name")).toContain("overflow-wrap: anywhere;");
    expect(phone).toContain(".dx-grant { display: grid; grid-template-columns: auto minmax(0, 1fr) auto;");
    expect(rule(phone, ".dx-grant-who")).toContain("grid-column: 2 / -1;");
    expect(rule(phone, ".dx-grant .dx-level, .dx-grant .dx-level-word")).toContain("width: auto;");
  });

  it("never scrolls the dialog sideways", () => {
    expect(rule(css, ".osui-dialog.dx-share")).toContain("width: min(560px, 100%);");
    expect(css).not.toMatch(/overflow-x:\s*(auto|scroll)/);
  });
});
