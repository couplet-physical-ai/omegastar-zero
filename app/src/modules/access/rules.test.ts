import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { checkField } from "../../ui";
import { BUILTIN_ROLES, MAX_ROLE_NAME, roleName } from "./rules";

const crate = new URL("../../../../crates/omz-identity/src/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, crate), "utf8");
const check = (value: string) => checkField("name", value, roleName, {});

describe("Access rules follow the server", () => {
  it("names roles as check_role does", () => {
    const access = read("access.rs");
    expect(access).toContain(`(1..=${MAX_ROLE_NAME}).contains(&name.len())`);
    expect(access).toContain("c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '-' | '_' | '.')");
    const createGroup = access.slice(access.indexOf("async fn create_group"));
    expect(createGroup).toMatch(/if name\.is_empty\(\) \{\s+return Err\(Error::field\(\s+"invalid_group_name",\s+"name",/);
    expect(createGroup).toMatch(/if name\.contains\('\/'\) \{\s+return Err\(Error::field\(\s+"invalid_group_name",\s+"name",/);
  });

  it("keeps the built-in and internal role names", () => {
    expect(read("bootstrap.rs")).toContain(`BUILTIN_ROLES: [&str; ${BUILTIN_ROLES.length}] = [${BUILTIN_ROLES.map((role) => `"${role}"`).join(", ")}]`);
    expect(read("auth.rs")).toContain(`role.starts_with("default-roles-") || role == "offline_access" || role == "uma_authorization"`);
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
