import { describe, expect, it } from "vitest";

import {
  mergeEffectiveAccess,
  permissionMatrix,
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
