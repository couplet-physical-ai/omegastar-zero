import { describe, expect, it } from "vitest";

import { ApiError } from "../api/client";
import { asSecurity, type Passkey, type Security } from "../api/security";
import {
  canAddPasskey,
  canDeletePasskey,
  canStopPassword,
  lastCredentialText,
  passkeyMeta,
  passkeyResult,
  passkeyReturn,
  passwordProblem,
  signInSummary,
} from "./credentials";
import { formatDate } from "./format";

const key = (id: string, last_used_at: string | null = null): Passkey => ({ id, label: `Key ${id}`, created_at: "2026-12-01T10:00:00Z", last_used_at });

function security(password: boolean, passkeys: Passkey[], available = true, linked: string[] = []): Security {
  return { password, password_temporary: false, passkeys, passkeys_available: available, unavailable_reason: available ? null : "no_domain", linked };
}

describe("last-credential protection", () => {
  it("lets you delete a passkey while a password or another passkey remains", () => {
    expect(canDeletePasskey(security(true, [key("a")])).allowed).toBe(true);
    expect(canDeletePasskey(security(false, [key("a"), key("b")])).allowed).toBe(true);
  });

  it("refuses to delete the only way in and says what to do", () => {
    const verdict = canDeletePasskey(security(false, [key("a")]));
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/only way to sign in/);
    expect(verdict.reason).toMatch(/set a password/);
  });

  it("stops the password only with a working passkey", () => {
    expect(canStopPassword(security(true, [key("a")])).allowed).toBe(true);
    expect(canStopPassword(security(true, [])).reason).toMatch(/Add a passkey first/);
    expect(canStopPassword(security(true, [key("a")], false)).reason).toMatch(/need a domain/);
    expect(canStopPassword(security(false, [key("a")])).allowed).toBe(false);
  });

  it("adds passkeys only once the server has a domain", () => {
    expect(canAddPasskey(security(true, [])).allowed).toBe(true);
    expect(canAddPasskey(security(true, [], false)).reason).toMatch(/not by an IP address/);
  });

  it("words the server's last_credential refusal and ignores other errors", () => {
    expect(lastCredentialText(new ApiError(409, "last_credential", "That is your last way in"))).toBe("That is your last way in");
    expect(lastCredentialText(new ApiError(409, "conflict", "other"))).toBeNull();
    expect(lastCredentialText(new Error("x"))).toBeNull();
  });
});

describe("summary and meta", () => {
  it.each([
    [security(true, [key("a")]), "You sign in with your password or a passkey."],
    [security(true, [key("a"), key("b")]), "You sign in with your password or 2 passkeys."],
    [security(true, []), "You sign in with your password."],
    [security(false, [key("a")]), "You sign in with a passkey. You have no password."],
    [security(false, []), "You have no password or passkey on this account."],
    [security(true, [key("a")], true, ["google"]), "You sign in with your password, a passkey or Google."],
    [security(false, [key("a")], true, ["google"]), "You sign in with a passkey or Google. You have no password."],
  ])("%#", (state, expected) => {
    expect(signInSummary(state)).toBe(expected);
  });

  it("shows when a passkey was added and last used, leaving out dates the server does not know", () => {
    expect(passkeyMeta(key("a"), formatDate)).toMatch(/^Added [^·]+2026$/);
    expect(passkeyMeta(key("a", "2026-12-15T09:00:00Z"), formatDate)).toMatch(/^Added .+ · Last used .+2026$/);
    expect(passkeyMeta({ ...key("a"), created_at: null }, formatDate)).toBe("");
  });

  it("words what the browser reported after adding a passkey", () => {
    expect(passkeyResult("added")).toEqual({ message: "Passkey added", tone: "ok" });
    expect(passkeyResult("wrong_account")?.tone).toBe("error");
    expect(passkeyResult("cancelled")?.message).toBe("No passkey was added");
    expect(passkeyResult(null)).toBeNull();
    expect(passkeyResult("something")).toBeNull();
  });

  it("a linked Google account counts as another way in", () => {
    expect(canDeletePasskey(security(false, [key("a")], true, ["google"])).allowed).toBe(true);
  });
});

describe("new passwords", () => {
  it("checks length, sameness and the confirmation", () => {
    expect(passwordProblem("", "")).toBe("");
    expect(passwordProblem("short", "")).toMatch(/at least 8/);
    expect(passwordProblem("longenough", "", "longenough")).toMatch(/different/);
    expect(passwordProblem("longenough", "longenougx")).toMatch(/do not match/);
    expect(passwordProblem("longenough", "longenough", "oldpassword")).toBe("");
  });
});

describe("asSecurity", () => {
  it("reads a full answer and drops entries without an id", () => {
    const parsed = asSecurity({
      password: true,
      passkeys: [{ id: "k1", label: "Laptop", created_at: "2026-12-01T00:00:00Z", last_used_at: null }, { label: "broken" }],
      password_temporary: true,
      passkeys_available: true,
      unavailable_reason: null,
      linked: ["google", 3],
    });
    expect(parsed.passkeys).toEqual([{ id: "k1", label: "Laptop", created_at: "2026-12-01T00:00:00Z", last_used_at: null }]);
    expect(parsed.password_temporary).toBe(true);
    expect(parsed.linked).toEqual(["google"]);
  });

  it("treats a missing answer as no methods and no domain reason", () => {
    expect(asSecurity(null)).toEqual({
      password: false,
      password_temporary: false,
      passkeys: [],
      passkeys_available: false,
      unavailable_reason: null,
      linked: [],
    });
    expect(asSecurity({ unavailable_reason: "no_domain" }).unavailable_reason).toBe("no_domain");
  });
});

describe("where the browser goes after adding a passkey", () => {
  it("comes back to this page in the web app", () => {
    expect(passkeyReturn(false)).toBe("/settings/security");
  });

  it("sends no return path from the desktop and phone apps", () => {
    expect(passkeyReturn(true)).toBeNull();
  });
});
