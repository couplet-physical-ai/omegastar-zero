import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkField } from "../../ui";
import { BUILTIN_ROLES, MAX_ROLE_NAME, roleName } from "./rules";

const identity = new URL("../../../../server/src/modules/identity/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, identity), "utf8");
const check = (value: string) => checkField("name", value, roleName, {});

describe("Access rules follow the server", () => {
  it("names roles as checkRole does", () => {
    const access = read("access.ts");
    expect(access).toContain(`length >= 1 && length <= ${MAX_ROLE_NAME} && /^[a-z0-9._-]*$/.test(name)`);
    const createGroup = access.slice(access.indexOf("export const createGroup"));
    expect(createGroup).toMatch(/if \(name === ""\) \{\s+throw OmzError\.field\("invalid_group_name", "name",/);
    expect(createGroup).toMatch(/if \(name\.includes\("\/"\)\) \{\s+throw OmzError\.field\("invalid_group_name", "name",/);
  });

  it("keeps the built-in and internal role names", () => {
    expect(read("bootstrap.ts")).toContain(`BUILTIN_ROLES: readonly string[] = [${BUILTIN_ROLES.map((role) => `"${role}"`).join(", ")}]`);
    expect(read("auth.ts")).toContain(`role.startsWith("default-roles-") || role === "offline_access" || role === "uma_authorization"`);
  });

  it("refuses the names the server refuses", () => {
    expect(check("ops.team_2-x")).toBeNull();
    expect(check("Ops")).toMatch(/lowercase/);
    expect(check("docs:read")).toMatch(/lowercase/);
    expect(check("admin")).toMatch(/built-in/);
    expect(check("default-roles-omz")).toMatch(/built-in/);
    expect(check("x".repeat(MAX_ROLE_NAME + 1))).toMatch(/at most 63/);
  });
});
