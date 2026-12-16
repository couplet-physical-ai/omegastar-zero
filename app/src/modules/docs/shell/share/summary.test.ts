// @vitest-environment jsdom
// The Info rail's access sentence and the words around it, case by case.

import { describe, expect, it } from "vitest";
import type { Grant, Level, PageAccess, SpaceAccess } from "../../data/types";
import { accessSentence, principalLabel, principalSub, sortGrants, whoPhrase } from "./summary";

const g = (principal: string, kind: Grant["kind"], label: string, level: Level, extra: Partial<Grant> = {}): Grant => ({ principal, kind, label, level, ...extra });
const everyone = (level: Level = "view") => g("everyone", "everyone", "Everyone in your organization", level);
const ada = (level: Level = "edit") => g("person:ada@example.com", "person", "Ada", level);
const grace = (level: Level = "edit") => g("person:grace@example.com", "person", "Grace", level);
const software = (level: Level = "edit") => g("department:software", "department", "Software", level, { member_count: 12 });
const SPACE = { id: "s", key: "ENG", name: "Engineering", icon: null };
const page = (restricted: boolean, grants: Grant[], from: PageAccess["inherits_from"] = { kind: "space", page: null, space: SPACE }): PageAccess => ({ restricted, inherits_from: from, grants, space_admins: [], my_level: "view", can_manage: false });
const space = (grants: Grant[]): SpaceAccess => ({ grants, my_level: "view", can_manage: false });

describe("accessSentence", () => {
  it("says everyone in your organization first, with the level in words", () => {
    expect(accessSentence(page(false, [everyone()]))).toBe("Everyone in your organization can view");
    expect(accessSentence(space([everyone("comment")]))).toBe("Everyone in your organization can comment");
  });

  it("adds who can do more than everyone, highest level first", () => {
    expect(accessSentence(space([everyone(), software("edit"), ada("admin")]), "Engineering")).toBe("Everyone in your organization can view; Ada (admin), Software (edit)");
    // Grants at or below everyone's level add nothing.
    expect(accessSentence(space([everyone("edit"), software("view")]))).toBe("Everyone in your organization can edit");
  });

  it("names a restricted page's people, grouped by level", () => {
    expect(accessSentence(page(true, [ada(), grace(), software()]))).toBe("Restricted: Ada, Grace and Software (edit)");
    expect(accessSentence(page(true, [grace("view"), ada("admin")]))).toBe("Restricted: Ada (admin), Grace (view)");
    expect(accessSentence(page(true, []))).toBe("Restricted: only space admins");
  });

  it("says where an inherited restriction comes from", () => {
    const from = { kind: "page" as const, page: { id: "p", title: "Payroll", icon: null, space_key: "ENG" }, space: SPACE };
    expect(accessSentence(page(false, [ada("admin")], from))).toBe("Restricted through “Payroll”: Ada (admin)");
  });

  it("a restricted list that includes everyone says so plainly, with the level in words", () => {
    expect(accessSentence(page(true, [everyone("comment"), ada("comment")]))).toBe("Restricted, but everyone in your organization can comment");
    expect(accessSentence(page(true, [everyone(), ada("admin")]))).toBe("Restricted, but everyone in your organization can view; Ada (admin)");
    const from = { kind: "page" as const, page: { id: "p", title: "Payroll", icon: null, space_key: "ENG" }, space: SPACE };
    expect(accessSentence(page(false, [everyone("edit")], from))).toBe("Restricted through “Payroll”, but everyone in your organization can edit");
    expect(accessSentence(page(false, [everyone("comment")]))).toBe("Everyone in your organization can comment");
  });

  it("caps long lists at three names", () => {
    const many = ["A", "B", "C", "D", "E"].map((n) => g(`person:${n}`, "person", n, "edit"));
    expect(accessSentence(page(true, many))).toBe("Restricted: A, B and C (edit) and 2 more");
  });

  it("speaks of spaces without everyone as a closed list", () => {
    expect(accessSentence(space([ada("admin"), software("edit")]))).toBe("Only Ada (admin), Software (edit)");
    expect(accessSentence(space([]), "Engineering")).toBe("Only admins of Engineering");
  });
});

describe("labels", () => {
  it("names agents, groups and everyone as people say them", () => {
    expect(principalLabel(g("agent:1", "agent", "Docs bot", "edit", { agent: { id: "1", name: "Docs bot" } }))).toBe("Docs bot (agent)");
    expect(principalLabel(everyone())).toBe("Everyone in your organization");
    expect(principalSub(software())).toBe("Department · 12 people");
    expect(principalSub(g("team:controls", "team", "Controls", "view", { member_count: 1 }))).toBe("Team · 1 person");
    expect(principalSub(g("role:role: software engineer", "role", "Role: Software Engineer", "view"))).toBe("Role");
    expect(whoPhrase([ada(), grace("view")])).toBe("Ada (edit), Grace (view)");
  });

  it("keeps rows in one order whatever their levels", () => {
    const rows = sortGrants([grace("admin"), software("view"), everyone(), ada("view")]);
    expect(rows.map((r) => r.label)).toEqual(["Everyone in your organization", "Software", "Ada", "Grace"]);
  });
});
// nollm-ignore-file: Folio ui port (ae2f4e8), its comments kept as written
