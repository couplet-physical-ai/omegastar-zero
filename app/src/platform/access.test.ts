import { describe, expect, it } from "vitest";

import { permits, sectionNeeds, trimForAccess } from "./access";
import { emptyLayout } from "./layout";
import type { Layout } from "./types";

const table = { id: "main", kind: "section", component: "os.table", props: { api: "assets" } };
const form = { id: "main", kind: "section", component: "os.form", props: { api: "assets" } };
const note = { id: "intro", kind: "section", component: "os.markdown", props: { text: "Hi" } };

function layout(): Layout {
  return {
    ...emptyLayout(),
    spaces: [
      {
        id: "operations",
        title: "Operations",
        home: "equipment",
        nav: [
          { id: "equipment", label: "Equipment", page: "equipment" },
          { id: "add", label: "Add", page: "add" },
          { id: "about", label: "About", page: "about" },
        ],
      },
      { id: "stock", title: "Stock", nav: [{ id: "list", label: "List", page: "equipment" }] },
      { id: "plain", title: "Plain" },
    ],
    global: [{ id: "g", label: "Equipment", page: "equipment" }],
    pages: {
      equipment: { id: "equipment", source: "config", sections: [table] },
      add: { id: "add", source: "config", sections: [form] },
      about: { id: "about", source: "config", sections: [note, { id: "col", kind: "column", children: [table] }] },
      "plugin:a.b/board": { id: "plugin:a.b/board", source: "plugin", component: "plugin:a.b/Board" },
    },
  };
}

describe("a layout trimmed to what the person may open", () => {
  it("names the permission each no-code section needs", () => {
    expect(sectionNeeds(table)).toBe("x.assets:read");
    expect(sectionNeeds(form)).toBe("x.assets:write");
    expect(sectionNeeds(note)).toBeNull();
    expect(sectionNeeds({ id: "x", props: { api: "" } })).toBeNull();
    expect(permits(["admin"], "x.a:read")).toBe(true);
    expect(permits(["x.a:read"], "x.a:read")).toBe(true);
    expect(permits(["member"], "x.a:read")).toBe(false);
  });

  it("drops pages, nav entries and spaces that only lead to APIs the person cannot use", () => {
    const trimmed = trimForAccess(layout(), ["member"]);
    expect(Object.keys(trimmed.pages).toSorted()).toEqual(["about", "plugin:a.b/board"]);
    expect(trimmed.pages.about?.sections).toEqual([note]);
    expect(trimmed.spaces.map((s) => s.id)).toEqual(["operations", "plain"]);
    expect(trimmed.spaces[0]?.nav?.map((n) => n.id)).toEqual(["about"]);
    expect(trimmed.spaces[0]?.home).toBe("about");
    expect(trimmed.global).toEqual([]);
  });

  it("keeps what the person may read, and forms only for writers", () => {
    const readers = trimForAccess(layout(), ["member", "x.assets:read"]);
    expect(Object.keys(readers.pages).toSorted()).toEqual(["about", "equipment", "plugin:a.b/board"]);
    expect(readers.spaces[0]?.home).toBe("equipment");
    expect(readers.spaces[0]?.nav?.map((n) => n.id)).toEqual(["equipment", "about"]);
    expect(readers.pages.about?.sections).toEqual(layout().pages.about?.sections);
    const writers = trimForAccess(layout(), ["x.assets:read", "x.assets:write"]);
    expect(writers).toEqual(layout());
    const admin = layout();
    expect(trimForAccess(admin, ["admin"])).toBe(admin);
  });
});
