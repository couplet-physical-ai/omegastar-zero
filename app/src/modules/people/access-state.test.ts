import { describe, expect, it } from "vitest";

import { accessState } from "./types";

const invite = (state: "open" | "expired") => ({ id: "i", state, email_editable: false, created_at: "", expires_at: "" });

describe("access state", () => {
  it("tells joined, invited, expired and inactive people apart", () => {
    expect(accessState({ active: true, joined_at: "2026-12-16T00:00:00Z", invite: null })).toBe("joined");
    expect(accessState({ active: true })).toBe("joined");
    expect(accessState({ active: true, joined_at: null, invite: invite("open") })).toBe("invited");
    expect(accessState({ active: true, joined_at: null, invite: invite("expired") })).toBe("invite_expired");
    expect(accessState({ active: true, joined_at: null, invite: null })).toBe("not_joined");
    expect(accessState({ active: false, joined_at: null, invite: invite("open") })).toBe("inactive");
    // A person whose sign-in account is gone, as the server lists them.
    expect(accessState({ active: true, joined_at: "2026-12-16T00:00:00Z", provisioning_status: "missing" })).toBe("missing");
  });
});
