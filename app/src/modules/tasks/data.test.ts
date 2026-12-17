import { describe, expect, it } from "vitest";

import { readEvent } from "./data";

const event = (kind: string) => ({ kind, project_id: null, task_id: null, ref: null, actor_id: "p-ria" });

describe("readEvent", () => {
  it("reloads the screens when a label is renamed or deleted, and only the lists when one is made", () => {
    expect(readEvent(event("label.created"))).toEqual({ change: null, lists: true });
    expect(readEvent(event("label.updated"))).toEqual({ change: { kind: "reload" }, lists: true });
    expect(readEvent(event("label.deleted"))).toEqual({ change: { kind: "reload" }, lists: true });
    expect(readEvent(event("project.updated"))).toEqual({ change: null, lists: true });
  });
});
