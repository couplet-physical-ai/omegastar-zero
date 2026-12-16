import { describe, expect, it } from "vitest";

import { tasksHome } from ".";

const space = (id: string, path: string | null, pages: string[]) => ({
  id,
  title: id,
  path,
  items: pages.map((page) => ({ id: page, label: page, page, path: `/p/${page}` })),
});

describe("tasksHome", () => {
  it("opens the Tasks space's home first", () => {
    expect(tasksHome([space("assets", "/p/assets.list", ["assets.list"]), space("tasks", "/p/tasks.board", ["tasks.board"])])).toBe("/p/tasks.board");
  });

  it("finds a Tasks page another space links to", () => {
    expect(tasksHome([space("work", null, ["notes.all", "tasks.mine"])])).toBe("/p/tasks.mine");
  });

  it("has nowhere to go without Tasks pages", () => {
    expect(tasksHome([space("assets", "/p/assets.list", ["assets.list"])])).toBeNull();
    expect(tasksHome([])).toBeNull();
  });
});
