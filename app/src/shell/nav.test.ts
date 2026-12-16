import { describe, expect, it } from "vitest";

import { landingPath, moduleIcon, navEntries, splitNav, visibleTo } from "./nav";

const registry = [
  { id: "people", name: "People", path: "/people" },
  { id: "chat", name: "Chat", path: "/chat" },
  { id: "docs", name: "Docs", path: "/docs" },
  { id: "builder", name: "Builder", path: "/builder", admin: true, server: "platform" },
];

const ids = (entries: { id: string }[]) => entries.map((entry) => entry.id);

describe("navEntries", () => {
  it("shows every registry entry before the server answers", () => {
    expect(ids(navEntries(registry, null, "admin"))).toEqual(["people", "chat", "docs", "builder"]);
  });

  it("keeps registry order, drops disabled and unknown-to-server entries, appends plugins", () => {
    const server = [
      { id: "setup", name: "Setup", enabled: true },
      { id: "docs", name: "Docs", enabled: false },
      { id: "chat", name: "Chat", enabled: true },
      { id: "people", name: "People", enabled: true },
      { id: "mcp", name: "MCP", enabled: true },
      { id: "assets", name: "Assets", enabled: true },
      { id: "fleet", name: "Fleet", enabled: false },
      { id: "services", name: "Service modules", enabled: true, kind: "built_in" as const },
      { id: "hello", name: "Hello", enabled: true, kind: "service" as const },
    ];
    expect(navEntries(registry, server, "member")).toEqual([
      registry[0],
      registry[1],
      { id: "assets", name: "Assets", path: "/assets" },
    ]);
  });
});

const server = (platform: boolean) => [
  { id: "people", name: "People", enabled: true },
  { id: "platform", name: "Platform", enabled: platform },
];

describe("Builder", () => {
  it("shows for admins while the platform module is on", () => {
    expect(ids(navEntries(registry, server(true), "admin"))).toEqual(["people", "builder"]);
    expect(ids(navEntries(registry, server(false), "admin"))).toEqual(["people"]);
  });

  it("never shows for members", () => {
    expect(ids(navEntries(registry, server(true), "member"))).toEqual(["people"]);
    expect(ids(navEntries(registry, null, "member"))).toEqual(["people", "chat", "docs"]);
    expect(registry.filter((entry) => visibleTo(entry, "member")).map((entry) => entry.id)).toEqual(["people", "chat", "docs"]);
  });
});

describe("moduleIcon", () => {
  it("falls back to a generic glyph for plugins", () => {
    expect(moduleIcon("people")).toBe("people");
    expect(moduleIcon("assets")).toBe("box");
  });
});

describe("splitNav", () => {
  const entries = ["people", "connections", "access", "passwords", "chat", "docs", "builder", "assets", "tasks"].map((id) => ({ id }));

  it("puts Tasks, Chat and Docs first and everything else under More in nav order", () => {
    const { primary, more } = splitNav(entries);
    expect(ids(primary)).toEqual(["tasks", "chat", "docs"]);
    expect(ids(more)).toEqual(["people", "connections", "access", "passwords", "builder", "assets"]);
  });

  it("leaves the primary row short when a module is off instead of promoting another", () => {
    const { primary, more } = splitNav([{ id: "people" }, { id: "docs" }, { id: "fleet" }]);
    expect(ids(primary)).toEqual(["docs"]);
    expect(ids(more)).toEqual(["people", "fleet"]);
  });
});

describe("Tasks", () => {
  const withTasks = [{ id: "tasks", name: "Tasks", path: "/tasks" }, ...registry];

  it("stays in the nav while the server has no Tasks module, so its page can say how to set it up", () => {
    const listed = [
      { id: "chat", name: "Chat", enabled: true },
      { id: "people", name: "People", enabled: true },
    ];
    expect(ids(navEntries(withTasks, listed, "member"))).toEqual(["tasks", "people", "chat"]);
  });
});

const on = (...names: string[]) => names.map((id) => ({ id, name: id, enabled: true }));

describe("landingPath", () => {
  const entries = [
    { id: "tasks", name: "Tasks", path: "/tasks" },
    { id: "chat", name: "Chat", path: "/chat" },
    { id: "docs", name: "Docs", path: "/docs" },
    { id: "people", name: "People", path: "/people" },
  ];
  it("opens Tasks once the server runs it", () => {
    expect(landingPath(entries, on("tasks", "chat", "docs"))).toBe("/tasks");
  });

  it("skips Tasks while it is not set up, and Chat while it is off", () => {
    expect(landingPath(entries, on("chat", "docs"))).toBe("/chat");
    expect(landingPath(entries.filter((entry) => entry.id !== "chat"), on("docs"))).toBe("/docs");
  });

  it("falls back to the first other page, and to nothing without pages", () => {
    expect(landingPath([entries[0]!, entries[3]!], on("people"))).toBe("/people");
    expect(landingPath([], null)).toBeNull();
  });

  it("does not pick Tasks before the server answers", () => {
    expect(landingPath(entries, null)).toBe("/chat");
  });

  it("opens the first pinned page of a saved layout", () => {
    expect(landingPath(entries, on("tasks", "chat", "docs", "people"), { pinned: ["people", "docs"], more: [] })).toBe("/people");
  });
});
