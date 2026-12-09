import { describe, expect, it } from "vitest";

import { moduleIcon, navEntries, visibleTo } from "./nav";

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
