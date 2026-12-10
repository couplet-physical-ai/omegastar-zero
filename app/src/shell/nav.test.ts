import { describe, expect, it } from "vitest";

import { moduleIcon, navEntries, phoneTabs, visibleTo } from "./nav";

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

describe("phoneTabs", () => {
  const entries = ["people", "connections", "access", "passwords", "chat", "docs", "builder", "assets"].map((id) => ({ id }));

  it("keeps the preferred modules on the bar in nav order and the rest under More", () => {
    const { bar, more } = phoneTabs(entries);
    expect(ids(bar)).toEqual(["people", "passwords", "chat", "docs"]);
    expect(ids(more)).toEqual(["connections", "access", "builder", "assets"]);
  });

  it("fills free slots in nav order when preferred modules are off", () => {
    const { bar, more } = phoneTabs([{ id: "builder" }, { id: "people" }, { id: "assets" }, { id: "fleet" }, { id: "tasks" }]);
    expect(ids(bar)).toEqual(["builder", "people", "assets", "fleet"]);
    expect(ids(more)).toEqual(["tasks"]);
  });

  it("puts everything on the bar when it fits", () => {
    expect(phoneTabs([{ id: "people" }, { id: "chat" }])).toEqual({ bar: [{ id: "people" }, { id: "chat" }], more: [] });
  });
});
