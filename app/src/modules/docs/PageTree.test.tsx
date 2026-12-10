import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PageTree } from "./PageTree";
import type { Page } from "./types";

const page: Page = {
  id: "p1",
  space_id: "s1",
  parent_id: null,
  position: 0,
  title: "How we work",
  content: { type: "doc", content: [] },
  plain_text: "",
  created_by: "a",
  updated_by: "a",
  updated_at: "2026-12-10T00:00:00Z",
  version: 1,
  deleted_at: null,
};

describe("the page tree", () => {
  it("lets writers drag pages", () => {
    const html = renderToStaticMarkup(<PageTree pages={[page]} onOpen={() => undefined} onMove={() => undefined} />);
    expect(html).toContain('draggable="true"');
    expect(html).toContain("Drop here to move to top level");
  });

  it("only opens pages for people who read the space", () => {
    const html = renderToStaticMarkup(<PageTree pages={[page]} onOpen={() => undefined} />);
    expect(html).toContain("How we work");
    expect(html).not.toContain("draggable");
    expect(html).not.toContain("Drop here");
  });
});
