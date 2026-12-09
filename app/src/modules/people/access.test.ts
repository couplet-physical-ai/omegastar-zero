import { describe, expect, it } from "vitest";

import { canAdminPeople, canWritePeople } from "./access";

describe("People permissions", () => {
  it("keeps read-only users out of write actions", () => {
    const permissions = ["people:read"];
    expect(canWritePeople(permissions)).toBe(false);
    expect(canAdminPeople(permissions)).toBe(false);
  });

  it("allows write operations without exposing admin-only actions", () => {
    const permissions = ["people:read", "people:write"];
    expect(canWritePeople(permissions)).toBe(true);
    expect(canAdminPeople(permissions)).toBe(false);
  });

  it("allows admins through their effective permissions", () => {
    const permissions = ["people:read", "people:write", "people:admin"];
    expect(canWritePeople(permissions)).toBe(true);
    expect(canAdminPeople(permissions)).toBe(true);
  });
});
