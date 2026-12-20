import { describe, expect, test } from "bun:test";

import { Actor } from "../../core/index.ts";
import { testState } from "../../core/testing.ts";
import { MENTIONS, hookHit } from "./mention.ts";
import type { Hit } from "./model.ts";

function user(roles: string[]): Actor {
  return Actor.user({ id: "00000000-0000-0000-0000-000000000ada", email: "ada@example.com", roles });
}

describe("mention", () => {
  test("the task kind is for whoever may read tasks", () => {
    expect([MENTIONS.kind(), MENTIONS.module(), MENTIONS.permission()]).toEqual(["task", "tasks", "tasks:read"]);
    const cases: [string[], boolean][] = [
      [["tasks:read"], true],
      [["tasks:write"], true],
      [["tasks:admin"], true],
      [["people:read"], false],
      [[], false],
    ];
    for (const [roles, readable] of cases) {
      expect(MENTIONS.readableBy(user(roles))).toBe(readable);
    }
  });

  test("a hit is the task by id with its ref", () => {
    const hit: Hit = {
      id: "k7x",
      ref: "OPS-3",
      title: "Pour the slab",
      project_id: "p1",
      status: "to-do",
      priority: "high",
    };
    expect(hookHit(hit)).toEqual({
      id: "k7x",
      label: "Pour the slab",
      detail: "OPS-3",
      url: "/tasks/k7x",
    });
  });

  test("no words ask the engine nothing", async () => {
    const state = await testState([]);
    const query = { q: "", offset: 0, take: 21 };
    expect(await MENTIONS.search(state, user(["tasks:read"]), query)).toEqual([]);
    const words = { ...query, q: "slab" };
    await expect(MENTIONS.search(state, user(["tasks:read"]), words)).rejects.toThrow();
  });
});
