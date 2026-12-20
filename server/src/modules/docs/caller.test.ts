import { describe, expect, test } from "bun:test";

import { Actor, NIL_UUID, uuidFromU128 } from "../../core/index.ts";

import { CACHE_SWEEP_AT, Level, LevelSchema, PRINCIPALS_TTL, PrincipalCache, type Principals, roleKeys } from "./caller.ts";

// One nanosecond, in ms.
const NANO = 1e-6;

function principals(): Principals {
  return { person_id: NIL_UUID, email: "ada@example.org", name: "Ada", keys: ["everyone"] };
}

describe("caller", () => {
  test("levels have their code rank name and wire form", () => {
    const cases = [
      [Level.View, 1, "view"],
      [Level.Comment, 2, "comment"],
      [Level.Edit, 3, "edit"],
      [Level.Admin, 4, "admin"],
    ] as const;
    for (const [level, code, name] of cases) {
      expect(Level.code(level)).toBe(code);
      expect(Level.rank(level)).toBe(code);
      expect(Level.fromRank(code)).toBe(level);
      expect(Level.name(level)).toBe(name);
      expect(JSON.parse(JSON.stringify(level))).toBe(name);
      expect(LevelSchema.parse(name)).toBe(level);
    }
    for (const rank of [-1, 0, 5]) {
      expect(Level.fromRank(rank), String(rank)).toBeNull();
    }
    expect(
      Level.lt(Level.View, Level.Comment) && Level.lt(Level.Comment, Level.Edit) && Level.lt(Level.Edit, Level.Admin),
    ).toBe(true);
  });

  test("role keys come from user roles and key scopes", () => {
    const user = Actor.user({ id: NIL_UUID, email: "", roles: ["Docs:Write", "a b", "admin"] });
    const key = Actor.apiKey({ key_id: NIL_UUID, owner: NIL_UUID, scopes: ["docs:read"] });
    const cases: [Actor, string[]][] = [
      [user, ["role:docs:write", "role:admin"]],
      [key, ["role:docs:read"]],
      [Actor.anonymous(), []],
      [Actor.setup(), []],
    ];
    for (const [actor, want] of cases) {
      expect(roleKeys(actor), JSON.stringify(actor)).toEqual(want);
    }
  });

  test("cached principals are reused until they are older than asked", () => {
    const cache = new PrincipalCache();
    const person = uuidFromU128(1n);
    // Whole milliseconds, so `at + TTL - at` is exactly the TTL.
    const at = Math.floor(performance.now());
    const edge = at + PRINCIPALS_TTL;
    const justBefore = at + Math.max(0, PRINCIPALS_TTL - NANO);
    expect(cache.fresh(person, PRINCIPALS_TTL, at)).toBeNull();
    cache.put(person, principals(), at);
    const seen = [
      cache.fresh(person, PRINCIPALS_TTL, justBefore),
      cache.fresh(person, PRINCIPALS_TTL, edge),
      cache.fresh(person, 0, at),
    ];
    expect(seen).toEqual([principals(), null, null]);
    cache.clear();
    expect(cache.lock().size).toBe(0);
  });

  test("a full cache drops expired entries and keeps fresh ones", () => {
    const cache = new PrincipalCache();
    const old = Math.floor(performance.now());
    const now = old + PRINCIPALS_TTL;
    const stale = CACHE_SWEEP_AT - 1;
    for (let id = 0; id < stale; id += 1) {
      cache.lock().set(uuidFromU128(BigInt(id)), [old, principals()]);
    }
    const kept = old + Math.max(0, PRINCIPALS_TTL - NANO);
    const max = (1n << 128n) - 1n;
    cache.put(uuidFromU128(max), principals(), kept);
    expect(cache.lock().size).toBe(CACHE_SWEEP_AT);
    cache.put(uuidFromU128(max - 1n), principals(), now);
    const left = [...cache.lock().keys()].toSorted();
    expect(left).toEqual([uuidFromU128(max - 1n), uuidFromU128(max)]);
  });
});
