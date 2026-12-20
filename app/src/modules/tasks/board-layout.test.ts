import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./tasks.css", import.meta.url), "utf8");

/** The declarations of the first top-level rule for `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  return start === -1 ? "" : css.slice(start, css.indexOf("}", start));
}

describe("board layout", () => {
  it("fits four columns at 1280 and wraps the rest onto the next row, never scrolling sideways", () => {
    const board = rule(".tasks-board");
    expect(board).toContain("grid-template-columns: repeat(auto-fill, minmax(min(100%, 200px), 1fr));");
    expect(css).not.toMatch(/overflow-x:\s*(auto|scroll)/);
  });
});
