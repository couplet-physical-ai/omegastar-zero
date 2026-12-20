// Port of the `#[cfg(test)] mod tests` of crates/omz-connections/src/access.rs.

import { describe, expect, test } from "bun:test";

import { Actor, nowTimestamp, OmzError, timestampFromMicros, timestampMicros } from "../../core/index.ts";
import { cacheExpiry, cacheIsFresh, type GrantAccess, hasLevel, instantNow, requirePerson } from "./access.ts";

describe("access", () => {
  test("group_cache_expires_after_sixty_seconds", () => {
    const now = instantNow();
    const expiresAt = cacheExpiry(now);

    // `Duration::from_secs(60)`, exactly: the clock is integer nanoseconds as `Instant` is.
    expect(expiresAt - now).toBe(60_000_000_000n);
    expect(cacheIsFresh(expiresAt, now)).toBe(true);
    expect(cacheIsFresh(expiresAt, expiresAt)).toBe(false);
  });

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
