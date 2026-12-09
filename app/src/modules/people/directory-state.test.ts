import { describe, expect, it } from "vitest";

import { appendPage, queryForDirectory } from "./directory-state";
import type { Person } from "./types";

const person = (id: string, name = id): Person => ({
  id,
  name,
  email: `${id}@example.test`,
});

describe("queryForDirectory", () => {
  it("includes active filters and the next cursor only", () => {
    expect(
      queryForDirectory(
        { search: "  Ada  ", team: "design", department: "", manager: "p-1" },
        "cursor-2",
      ),
    ).toEqual({ q: "Ada", team_id: "design", manager_id: "p-1", cursor: "cursor-2" });
  });
});

describe("appendPage", () => {
  it("appends the next page and replaces repeated people in place", () => {
    expect(
      appendPage([person("p-1", "Old name")], {
        items: [person("p-2"), person("p-1", "Updated name")],
        next_cursor: null,
      }),
    ).toEqual([person("p-1", "Updated name"), person("p-2")]);
  });
});
