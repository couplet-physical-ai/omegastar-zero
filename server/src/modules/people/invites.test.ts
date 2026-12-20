import { describe, expect, test } from "bun:test";

import { newId, nowTimestamp, OmzError, timestampFromMicros, timestampMicros } from "../../core/index.ts";
import { check, chosenEmail, days, host, type InviteRow, link } from "./invites.ts";
import { type InviteOptions, Person, type ProfileRow } from "./model.ts";

const MICROS_PER_DAY = 86_400_000_000n;

function person(): Person {
  const profile: ProfileRow = {
    id: newId(),
    email: "lin@example.com",
    name: "Lin",
    title: null,
    department_id: null,
    manager_id: null,
    phone: null,
    location: null,
    timezone: null,
    pronouns: null,
    bio: null,
    status_text: null,
    status_emoji: null,
    start_date: null,
    provisioning_status: "ready",
    active: true,
    joined_at: null,
    created_at: nowTimestamp(),
    updated_at: nowTimestamp(),
  };
  return Person.fromRow(profile);
}

function row(): InviteRow {
  return {
    id: newId(),
    person_id: newId(),
    email_editable: false,
    created_by: null,
    expires_at: timestampFromMicros(timestampMicros(nowTimestamp()) + MICROS_PER_DAY),
    used_at: null,
    revoked_at: null,
  };
}

/// `"ok"`, or the code of the `Domain` error `run` throws.
function code(run: () => void): string {
  try {
    run();
    return "ok";
  } catch (error) {
    if (error instanceof OmzError && error.kind === "domain" && error.code !== undefined) return error.code;
    throw new Error(`unexpected ${String(error)}`, { cause: error });
  }
}

function withDays(value: number | undefined): InviteOptions {
  return { expires_in_days: value, email_editable: undefined };
}

describe("invites", () => {
  test("links_last_one_to_thirty_days", () => {
    expect(days(withDays(undefined))).toBe(7);
    expect(days(withDays(1))).toBe(1);
    expect(days(withDays(30))).toBe(30);
    expect(() => days(withDays(0))).toThrow(OmzError);
    expect(() => days(withDays(31))).toThrow(OmzError);
  });

  test("links_point_at_the_join_page_of_the_server", () => {
    expect(link("https://work.example.com/", "abc")).toBe("https://work.example.com/join/abc");
    expect(link("https://203.0.113.7:7443", "abc")).toBe("https://203.0.113.7:7443/join/abc");
    expect(host("https://203.0.113.7:7443/")).toBe("203.0.113.7:7443");
    expect(host("work.example.com")).toBe("work.example.com");
  });

  test("used_revoked_and_expired_links_say_why", () => {
    const now = nowTimestamp();
    const open = row();
    const active = person();
    const inactive: Person = { ...person(), active: false };
    expect(code(() => check(open, active, now))).toBe("ok");
    const used: InviteRow = { ...open, used_at: now };
    expect(code(() => check(used, active, now))).toBe("invite_used");
    const revoked: InviteRow = { ...open, revoked_at: now };
    expect(code(() => check(revoked, active, now))).toBe("invite_revoked");
    expect(code(() => check(open, inactive, now))).toBe("invite_revoked");
    const expired: InviteRow = { ...open, expires_at: now };
    expect(code(() => check(expired, active, now))).toBe("invite_expired");
  });

  test("the_email_changes_only_when_the_invite_allows_it", () => {
    const lin = person();
    const locked = row();
    const editable: InviteRow = { ...locked, email_editable: true };
    expect(chosenEmail(locked, lin, undefined)).toBeUndefined();
    expect(chosenEmail(locked, lin, " LIN@example.com ")).toBeUndefined();
    let refused: unknown;
    try {
      chosenEmail(locked, lin, "lin@other.example");
    } catch (error) {
      refused = error;
    }
    expect(refused instanceof OmzError && refused.kind === "bad_request" && refused.code === "email_locked").toBe(
      true,
    );
    expect(chosenEmail(editable, lin, "Lin@Other.example")).toBe("lin@other.example");
    expect(() => chosenEmail(editable, lin, "not an email")).toThrow();
  });
});
