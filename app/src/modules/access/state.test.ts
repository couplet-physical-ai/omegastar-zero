import { describe, expect, it } from "vitest";

import { permissionText } from "./fields";

import {
  mergeEffectiveAccess,
  knowModuleNames,
  moduleLabel,
  permissionMatrix,
  roleDescription,
  rolePermissions,
  selectedPermissions,
  setPermission,
  type AccessRole,
  type PermissionCatalogItem,
} from "./state";

const catalog: PermissionCatalogItem[] = [
  { id: "docs:read", module: "docs", level: "read" },
  { id: "docs:write", module: "docs", level: "write" },
  { id: "docs:admin", module: "docs", level: "admin" },
  { id: "people:read", module: "people", level: "read" },
  { id: "people:write", module: "people", level: "write" },
  { id: "people:admin", module: "people", level: "admin" },
];

describe("permissionMatrix", () => {
  it("reflects implied lower levels and submits only the highest selected level", () => {
    const matrix = permissionMatrix(catalog, ["docs:admin", "people:read"]);

    expect(matrix).toEqual({
      docs: { read: true, write: true, admin: true },
      people: { read: true, write: false, admin: false },
    });
    expect(selectedPermissions(matrix)).toEqual(["docs:admin", "people:read"]);
  });

  it("keeps the matrix hierarchy consistent when a level changes", () => {
    const write = setPermission(permissionMatrix(catalog), "docs", "write", true);
    expect(write.docs).toEqual({ read: true, write: true, admin: false });

    const admin = setPermission(write, "docs", "admin", true);
    expect(admin.docs).toEqual({ read: true, write: true, admin: true });

    const readOnly = setPermission(admin, "docs", "write", false);
    expect(readOnly.docs).toEqual({ read: true, write: false, admin: false });
    expect(selectedPermissions(readOnly)).toEqual(["docs:read"]);
  });
});

describe("mergeEffectiveAccess", () => {
  it("merges role sources for effective permissions without losing shared grants", () => {
    const roles: AccessRole[] = [
      { name: "member", description: "", kind: "builtin", permissions: ["docs:read", "people:read"] },
      { name: "writer", description: "", kind: "custom", permissions: ["docs:read", "docs:write"] },
    ];

    expect(mergeEffectiveAccess(["docs:read", "docs:write", "people:read"], ["writer", "member"], roles)).toEqual([
      { id: "docs:read", module: "docs", level: "read", sources: ["member", "writer"] },
      { id: "docs:write", module: "docs", level: "write", sources: ["writer"] },
      { id: "people:read", module: "people", level: "read", sources: ["member"] },
    ]);
  });

  it("keeps effective permissions whose source role is not in the role catalogue", () => {
    expect(mergeEffectiveAccess(["chat:read"], ["chat:read"], [])).toEqual([
      { id: "chat:read", module: "chat", level: "read", sources: ["chat:read"] },
    ]);
  });
});

describe("module names and own permissions", () => {
  it("names modules the way people read them", () => {
    expect(["drive", "expenses", "erp", "procure", "x.vendor_list", "x.cost-centers", "passwords", "audit"].map(moduleLabel)).toEqual([
      "Drive",
      "Expenses",
      "ERP",
      "Procurement",
      "Vendor list API",
      "Cost centers API",
      "Passwords",
      "Audit log",
    ]);
    expect(["crm", "meet"].map(moduleLabel)).toEqual(["CRM", "Meetings"]);
    // A service module reads as the name its manifest gives once the server's list is known.
    expect(moduleLabel("notes2")).toBe("Notes2");
    knowModuleNames([
      { id: "notes2", name: "Notes", kind: "service" },
      { id: "meet", name: "Meet", kind: "built_in" },
    ]);
    expect(["notes2", "meet"].map(moduleLabel)).toEqual(["Notes", "Meetings"]);
  });

  it("uses the sidebar and Modules page names for every module id", () => {
    expect(["meet", "erp", "mcp", "notify", "ui", "services", "vault", "passwords", "mentions", "platform", "setup", "x.vendor_list"].map(moduleLabel)).toEqual([
      "Meetings",
      "ERP",
      "MCP",
      "Notifications",
      "Sidebar",
      "Service modules",
      "Passwords",
      "Passwords",
      "Mentions",
      "Builder",
      "Setup",
      "Vendor list API",
    ]);
  });

  it("shows what a module's own permission allows, never its raw id", () => {
    const own: PermissionCatalogItem[] = [{ id: "erp:approve", module: "erp", level: "approve", description: "Approve orders" }];
    expect(permissionText("erp:approve", "approve", own)).toBe("Approve orders");
    expect(permissionText("drive:share_public", "share_public", own)).toBe("Make public links to files and folders");
    expect(permissionText("tasks:pin_top", "pin_top", own)).toBe("Pin top");
    expect(permissionText("drive:write", "write", own)).toBe("Write");
  });

  it("keeps a module's own permissions next to the highest level of each module", () => {
    const withOwn: PermissionCatalogItem[] = [...catalog, { id: "drive:read", module: "drive", level: "read" }, { id: "drive:share_public", module: "drive", level: "share_public" }];
    expect(rolePermissions(withOwn, ["docs:read", "docs:write", "drive:share_public", "gone:thing"])).toEqual(["docs:write", "drive:share_public"]);
  });
});

describe("roleDescription", () => {
  it("never shows the identity server's own note to a person", () => {
    expect(roleDescription({ name: "admin", kind: "builtin", description: "omz admin" })).toBe("Can do everything, including who gets which access.");
    expect(roleDescription({ name: "guest", kind: "builtin", description: "omz guest" })).toBe("Sees only what people share with them.");
    expect(roleDescription({ name: "drive:read", kind: "permission", description: "omz drive:read" })).toBe("A built-in role.");
  });

  it("keeps what a person wrote on a custom role", () => {
    expect(roleDescription({ name: "buyers", kind: "custom", description: "Buys parts" })).toBe("Buys parts");
    expect(roleDescription({ name: "buyers", kind: "custom", description: "" })).toBe("Custom permission set.");
  });
});
