import { describe, expect, test } from "bun:test";

import { addedCatalog, announce, description, type ModuleAccess, Origin, roles, staleRoles, withdraw } from "./modules.ts";

describe("modules", () => {
  test("announced_modules_join_the_catalog_until_withdrawn", () => {
    const access: ModuleAccess = {
      id: "zz_catalog_test",
      permissions: { "zz_catalog_test:approve": "Approve" },
      defaults: {},
    };
    expect(roles(access)).toEqual([
      ["zz_catalog_test:read", "omz zz_catalog_test:read"],
      ["zz_catalog_test:write", "omz zz_catalog_test:write"],
      ["zz_catalog_test:admin", "omz zz_catalog_test:admin"],
      ["zz_catalog_test:approve", "Approve"],
    ]);
    announce(access);
    expect(addedCatalog()).toContain("zz_catalog_test:approve");
    expect(description("zz_catalog_test:approve")).toBe("Approve");
    expect(description("zz_catalog_test:read")).toBeUndefined();
    expect(description("nothing")).toBeUndefined();
    withdraw("zz_catalog_test");
    expect(addedCatalog().some((p) => p.startsWith("zz_catalog_test:"))).toBe(false);
  });

  test("stale_roles_are_the_module_s_undeclared_ones", () => {
    const existing = ["hello:read", "hello:old", "hello:greet", "hellox:read", "admin", "hello:admin"];
    const keep = ["hello:greet"];
    expect(staleRoles(existing, "hello:", keep, Origin.Added)).toEqual(["hello:read", "hello:old", "hello:admin"]);
    expect(staleRoles(existing, "hello:", keep, Origin.BuiltIn)).toEqual(["hello:old"]);
    expect(staleRoles(existing, "hello:", [], Origin.Added)).toEqual([
      "hello:read",
      "hello:old",
      "hello:greet",
      "hello:admin",
    ]);
  });
});
