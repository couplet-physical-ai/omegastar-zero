import { describe, expect, it } from "vitest";

import { canChangeTrashed } from "./Trash";
import type { Page, Space, SpaceAccess } from "./types";

const viewer = { id: "p1", roles: ["member"], permissions: ["docs:read", "docs:write"] };
const open = { id: "s1", key: "open", visibility: "everyone", created_by: "p9" } as Space;
const closed = { id: "s2", key: "closed", visibility: "members", created_by: "p9" } as Space;
const page = (space: Space) => ({ id: `in-${space.id}`, space_id: space.id }) as Page;
const level = (value: "read" | "write"): SpaceAccess => ({ visibility: "members", members: [{ person_id: "p1", level: value }], groups: [] });

describe("restoring and purging trashed pages", () => {
  it("follows the right to change pages in the page's space", () => {
    const spaces = [open, closed];
    expect(canChangeTrashed(viewer, page(open), spaces, {})).toBe(true);
    expect(canChangeTrashed({ ...viewer, permissions: ["docs:read"] }, page(open), spaces, {})).toBe(false);
    expect(canChangeTrashed(viewer, page(closed), spaces, { s2: level("read") })).toBe(false);
    expect(canChangeTrashed(viewer, page(closed), spaces, { s2: level("write") })).toBe(true);
    expect(canChangeTrashed(viewer, page(closed), spaces, { s2: null })).toBe(true);
    expect(canChangeTrashed(viewer, { id: "x", space_id: "gone" } as Page, spaces, {})).toBe(false);
  });

  it("ignores a stale access list of a space open to everyone", () => {
    expect(canChangeTrashed(viewer, page(open), [open], { s1: level("read") })).toBe(true);
  });
});
