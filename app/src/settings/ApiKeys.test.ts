import { describe, expect, it } from "vitest";

import { scopeChoices } from "./ApiKeys";

describe("scopeChoices", () => {
  it("offers built-in roles and permissions, but not custom roles", () => {
    expect(scopeChoices(["member", "team-lead", "chat:read"], ["chat:read", "docs:write"])).toEqual(["member", "chat:read", "docs:write"]);
  });

  it("lists each scope once", () => {
    expect(scopeChoices(["admin", "admin"], ["people:read", "people:read"])).toEqual(["admin", "people:read"]);
  });
});
