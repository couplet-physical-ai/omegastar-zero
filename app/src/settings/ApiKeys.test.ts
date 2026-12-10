import { describe, expect, it } from "vitest";

import { groupScopes, scopeChoices, scopePreview } from "./ApiKeys";

describe("scopeChoices", () => {
  it("offers built-in roles and permissions, but not custom roles", () => {
    expect(scopeChoices(["member", "team-lead", "chat:read"], ["chat:read", "docs:write"])).toEqual(["member", "chat:read", "docs:write"]);
  });

  it("lists each scope once", () => {
    expect(scopeChoices(["admin", "admin"], ["people:read", "people:read"])).toEqual(["admin", "people:read"]);
  });
});

describe("scopePreview", () => {
  it("shows roles first and counts the rest", () => {
    expect(scopePreview(["chat:read", "admin", "docs:read", "docs:write", "people:read"])).toEqual({ shown: ["admin", "chat:read", "docs:read"], more: 2 });
  });

  it("shows a fourth scope instead of a lone '+1 more'", () => {
    expect(scopePreview(["a:read", "b:read", "c:read", "d:read"])).toEqual({ shown: ["a:read", "b:read", "c:read", "d:read"], more: 0 });
  });
});

describe("groupScopes", () => {
  it("puts roles first and groups permissions by module in name order", () => {
    expect(groupScopes(["people:read", "chat:write", "member", "chat:read"])).toEqual([
      ["Roles", ["member"]],
      ["chat", ["write", "read"]],
      ["people", ["read"]],
    ]);
  });

  it("has no roles group when a key carries only permissions", () => {
    expect(groupScopes(["docs:read"])).toEqual([["docs", ["read"]]]);
  });
});
