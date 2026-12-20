import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./tasks.css", import.meta.url), "utf8");

/** The declarations of the first top-level rule for `selector`. */
function rule(selector: string): string {
  const start = css.indexOf(`\n${selector} {`);
  return start === -1 ? "" : css.slice(start, css.indexOf("}", start));
}

describe("board layout", () => {
  it("keeps every column on one row on wide screens, scrolling sideways instead of wrapping", () => {
    const board = rule(".tasks-board");
    expect(board).toContain("grid-auto-flow: column;");
    expect(board).toContain("overflow-x: auto;");
    expect(board).not.toContain("auto-fill");
  });
});
