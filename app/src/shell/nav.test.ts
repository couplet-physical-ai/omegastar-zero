import { describe, expect, it } from "vitest";

import { moduleIcon, navEntries } from "./nav";

const registry = [
  { id: "people", name: "People", path: "/people" },
  { id: "chat", name: "Chat", path: "/chat" },
  { id: "docs", name: "Docs", path: "/docs" },
];

describe("navEntries", () => {
  it("shows every registry entry before the server answers", () => {
    expect(navEntries(registry, null).map((entry) => entry.id)).toEqual(["people", "chat", "docs"]);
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
    expect(navEntries(registry, server)).toEqual([
      registry[0],
      registry[1],
      { id: "assets", name: "Assets", path: "/assets" },
    ]);
  });
});

describe("moduleIcon", () => {
  it("falls back to a generic glyph for plugins", () => {
    expect(moduleIcon("people")).toBe("people");
    expect(moduleIcon("assets")).toBe("box");
  });
});
