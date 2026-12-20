import { describe, expect, it } from "vitest";

import { modules as builtIn } from "../modules/registry";
import type { PlatformSpace } from "../platform";
import { landingPath, moduleIcon, navEntries, navGroups, serviceHolds, spaceIcon, splitNav, visibleTo } from "./nav";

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
      { id: "audit", name: "Audit", enabled: true, kind: "built_in" as const },
      { id: "hello", name: "Hello", enabled: true, kind: "service" as const },
    ];
    expect(navEntries(registry, server, "member")).toEqual([
      registry[0],
      registry[1],
      { id: "assets", name: "Assets", path: "/assets" },
    ]);
  });
});

describe("a service module under a built-in module's id", () => {
  it("opens no built-in page and no audit log", () => {
    const pages = [...registry, { id: "crm", name: "CRM", path: "/crm" }];
    const held = [
      { id: "people", name: "People", enabled: true, kind: "built_in" as const },
      { id: "crm", name: "Old CRM", enabled: true, kind: "service" as const },
      { id: "audit", name: "Old audit", enabled: true, kind: "service" as const },
    ];
    expect(ids(navEntries(pages, held, "admin"))).toEqual(["people"]);
    expect([serviceHolds(held, "audit"), serviceHolds(held, "people"), serviceHolds(null, "audit")]).toEqual([true, false, false]);
    const built = held.map((module) => ({ ...module, kind: "built_in" as const }));
    expect(ids(navEntries(pages, built, "admin"))).toEqual(["people", "crm"]);
    expect(serviceHolds(built, "audit")).toBe(false);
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

  it("gives the 0.3.0 modules and Sign their own glyphs", () => {
    expect([moduleIcon("expenses"), moduleIcon("crm"), moduleIcon("sign"), moduleIcon("drive")]).toEqual(["receipt", "briefcase", "pencil", "folder"]);
  });

  it("gives every built-in page and CRM a glyph of its own", () => {
    // CRM may or may not be in the registry yet; it counts once either way.
    // A module added in a checkout has no glyph of its own: it takes the generic one, as plugins do.
    const pages = [...new Set([...builtIn.map((entry) => entry.id), "crm"])].filter((id) => moduleIcon(id) !== moduleIcon("assets"));
    expect(new Set(pages.map(moduleIcon)).size).toBe(pages.length);
    const release = ["tasks", "chat", "docs", "drive", "meet", "erp", "expenses", "crm", "sign", "people", "connections", "access", "passwords", "proxmox", "builder"];
    for (const id of release) expect(moduleIcon(id), id).not.toBe(moduleIcon("assets"));
    for (const id of ["sign", "expenses", "crm"]) expect(moduleIcon(id), id).not.toBe(moduleIcon("assets"));
  });
});

describe("the registry's nav order", () => {
  const order = builtIn.map((entry) => entry.id);

  it("puts the everyday pages first, then work modules, then admin tools", () => {
    expect(order.slice(0, 3)).toEqual(["tasks", "chat", "docs"]);
    const work = ["drive", "meet", "erp", "expenses", "sign", "people"].map((id) => order.indexOf(id));
    expect(work.every((at) => at > 2)).toBe(true);
    expect(work).toEqual(work.toSorted((a, b) => a - b));
    for (const tool of ["connections", "access", "passwords", "proxmox", "builder"]) expect(order.indexOf(tool), tool).toBeGreaterThan(Math.max(...work));
    expect(order.at(-1)).toBe("builder");
  });

  it("keeps Expenses next to ERP", () => {
    expect(order.indexOf("expenses")).toBe(order.indexOf("erp") + 1);
  });

  it("names every page with one capitalized word or an acronym", () => {
    for (const entry of builtIn) expect(entry.name, entry.id).toMatch(/^[A-Z][A-Za-z]*$/);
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

const space = (id: string, group: boolean, pages = ["home"]): PlatformSpace => ({
  id,
  title: id,
  path: `/p/${id}`,
  items: pages.map((page) => ({ id: page, label: page, page, path: `/p/${id}/${page}` })),
  group,
});

describe("navGroups", () => {
  it("makes groups of the spaces that ask for it and keeps the rest as lists under More", () => {
    const { groups, lists } = navGroups([space("procure", true, ["home", "requests"]), space("board", false)], [{ id: "chat" }]);
    expect(groups.map((group) => [group.id, group.name, group.group, group.space.items.length])).toEqual([["procure", "procure", true, 2]]);
    expect(ids(lists)).toEqual(["board"]);
  });

  it("keeps a group a list when it has no pages, a layout cannot name it, or a module has its id", () => {
    const { groups, lists } = navGroups(
      [space("empty", true, []), space("acme.board", true), space("Upper", true), space("chat", true), space("ok_1", true), space("ok_1", true)],
      [{ id: "chat" }],
    );
    expect(ids(groups)).toEqual(["ok_1"]);
    expect(ids(lists)).toEqual(["empty", "acme.board", "Upper", "chat", "ok_1"]);
  });

  it("gives a space the icon its plugin named, or a page glyph", () => {
    expect(spaceIcon("box")).toBe("box");
    expect(spaceIcon("no-such-icon")).toBe("doc");
    expect(spaceIcon(undefined)).toBe("doc");
  });
});

describe("splitNav with groups", () => {
  const nav = [{ id: "tasks" }, { id: "chat" }, { id: "docs" }, { id: "people" }, { id: "procure", group: true }, { id: "hello", group: true }];

  it("puts a group no layout names after the pinned pages, so it shows without arranging", () => {
    const { primary, more } = splitNav(nav);
    expect(ids(primary)).toEqual(["tasks", "chat", "docs", "procure", "hello"]);
    expect(ids(more)).toEqual(["people"]);
  });

  it("places a group where a layout puts it, pinned or under More", () => {
    const pinned = splitNav(nav, { pinned: ["procure", "chat"], more: ["people", "hello"] });
    expect(ids(pinned.primary)).toEqual(["procure", "chat"]);
    expect(ids(pinned.more)).toEqual(["people", "hello", "tasks", "docs"]);
  });
});
