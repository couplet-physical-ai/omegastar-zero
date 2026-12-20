import { describe, expect, it } from "vitest";

import { groupScopes, keyDate, scopeChoices, scopeLabel, scopePreview } from "./ApiKeys";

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

describe("scopeLabel", () => {
  it("names roles and permissions the way the Roles page does, never as raw ids", () => {
    expect(["admin", "member", "access:admin", "erp:approve", "drive:share_public", "meet:read", "x.vendor_list:read"].map(scopeLabel)).toEqual([
      "Admin",
      "Member",
      "Access admin",
      "ERP approve",
      "Drive share public",
      "Meetings read",
      "Vendor list API read",
    ]);
  });
});

describe("keyDate", () => {
  const today = new Date(2026, 11, 20, 12, 0);

  it("drops the year for this year's dates, like every other list", () => {
    const shown = keyDate(new Date(2026, 11, 20, 9, 30).toISOString(), "—", today);
    expect(shown).toContain("20");
    expect(shown).not.toContain("2026");
  });

  it("keeps the year for other years and falls back when there is no date", () => {
    expect(keyDate(new Date(2025, 5, 1, 9, 0).toISOString(), "—", today)).toContain("2025");
    expect(keyDate(null, "never", today)).toBe("never");
    expect(keyDate("not a date", "never", today)).toBe("never");
  });
});
