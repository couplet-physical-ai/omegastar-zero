
import { describe, expect, test } from "bun:test";

import { Actor, nowTimestamp, OmzError, timestampFromMicros, timestampMicros } from "../../core/index.ts";
import { type GrantAccess, hasLevel, requirePerson } from "./access.ts";

describe("access", () => {
  test("grant_expiry_is_exclusive_and_future_grants_are_active", () => {
    const now = timestampMicros(nowTimestamp());
    const active: GrantAccess = { level: "read", expires_at: timestampFromMicros(now + 60_000_000n) };
    const boundary: GrantAccess = { level: "read", expires_at: timestampFromMicros(now) };
    const expired: GrantAccess = { level: "read", expires_at: timestampFromMicros(now - 60_000_000n) };
    const permanent: GrantAccess = { level: "read", expires_at: null };

    expect(hasLevel([active], "read", now)).toBe(true);
    expect(hasLevel([boundary], "read", now)).toBe(false);
    expect(hasLevel([expired], "read", now)).toBe(false);
    expect(hasLevel([permanent], "read", now)).toBe(true);
  });

  test("only a person passes require_person", () => {
    const id = "0190b6d6-8a6e-7000-8000-000000000001";
    expect(requirePerson(Actor.user({ id, email: "a@example.test", roles: [] }))).toBe(id);
    expect(() => requirePerson(Actor.anonymous())).toThrow(OmzError);
    expect(() => requirePerson(Actor.localRoot())).toThrow(OmzError.unauthorized().message);
  });
});
