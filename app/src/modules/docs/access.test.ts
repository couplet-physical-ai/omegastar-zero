import { describe, expect, it } from "vitest";

import { canManageSpace, canWriteSpace, withGroup, withMember } from "./access";
import type { SpaceAccess } from "./types";

const writer = { id: "p1", roles: ["member", "engineer"], permissions: ["docs:read", "docs:write"] };
const space = { created_by: "p9" };
const members = (patch: Partial<SpaceAccess>): SpaceAccess => ({ visibility: "members", members: [], groups: [], ...patch });

describe("canWriteSpace", () => {
  it("lets Docs writers change spaces open to everyone, and nobody without docs:write", () => {
    expect(canWriteSpace(writer, space, { visibility: "everyone", members: [], groups: [] })).toBe(true);
    expect(canWriteSpace({ ...writer, permissions: ["docs:read"] }, space, null)).toBe(false);
  });

  it("follows member and group levels in a members-only space", () => {
    expect(canWriteSpace(writer, space, members({ members: [{ person_id: "p1", level: "read" }] }))).toBe(false);
    expect(canWriteSpace(writer, space, members({ members: [{ person_id: "p1", level: "write" }] }))).toBe(true);
    expect(canWriteSpace(writer, space, members({ groups: [{ key: "engineer", level: "read" }] }))).toBe(false);
    expect(canWriteSpace(writer, space, members({ groups: [{ key: "engineer", level: "write" }] }))).toBe(true);
    expect(canWriteSpace(writer, space, members({ groups: [{ key: "design", level: "write" }] }))).toBe(false);
  });

  it("always lets the creator and Docs admins write", () => {
    expect(canWriteSpace(writer, { created_by: "p1" }, members({}))).toBe(true);
    expect(canWriteSpace({ id: "a", roles: ["admin"], permissions: [] }, space, members({}))).toBe(true);
    expect(canWriteSpace({ id: "a", roles: [], permissions: ["docs:admin"] }, space, members({}))).toBe(true);
  });

  it("leaves the decision to the server when the access list did not load", () => {
    expect(canWriteSpace(writer, space, null)).toBe(true);
  });
});

describe("canManageSpace", () => {
  it("is for Docs admins and the creator", () => {
    expect(canManageSpace(writer, space)).toBe(false);
    expect(canManageSpace(writer, { created_by: "p1" })).toBe(true);
    expect(canManageSpace({ ...writer, permissions: ["docs:admin"] }, space)).toBe(true);
  });
});

describe("withMember and withGroup", () => {
  it("adds a person once and changes the level of one already listed", () => {
    const one = withMember(members({}), { person_id: "p1", level: "read" });
    const two = withMember(one, { person_id: "p2", level: "write" });
    expect(withMember(two, { person_id: "p1", level: "write" }).members).toEqual([
      { person_id: "p1", level: "write" },
      { person_id: "p2", level: "write" },
    ]);
  });

  it("adds a trimmed group once and ignores a blank one", () => {
    const one = withGroup(members({}), " engineer ", "read");
    expect(withGroup(one, "engineer", "write").groups).toEqual([{ key: "engineer", level: "write" }]);
    expect(withGroup(one, "  ", "write")).toBe(one);
  });
});
