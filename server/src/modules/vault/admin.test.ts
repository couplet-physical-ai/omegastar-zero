import { describe, expect, test } from "bun:test";

import { SerdeError } from "../../core/index.ts";
import { Account, VaultOrg, VaultUser } from "./admin.ts";

function listed(status: number, enabled: boolean | undefined): Account {
  const user: Record<string, unknown> = { id: "u", email: "u@example.com", _status: status };
  if (enabled !== undefined) user["userEnabled"] = enabled;
  return VaultUser.parse(new TextEncoder().encode(JSON.stringify(user))).account();
}

function org(role: number | undefined): VaultOrg {
  return new VaultOrg("o", "Shared", role);
}

describe("tests", () => {
  test("a_disabled_account_is_the_one_vaultwarden_lists_as_not_enabled", () => {
    expect(listed(0, true)).toBe(Account.Registered);
    expect(listed(1, true)).toBe(Account.Invited);
    expect(listed(0, false)).toBe(Account.Disabled);
    expect(listed(1, false)).toBe(Account.Disabled);
    expect(listed(0, undefined)).toBe(Account.Registered);
    expect(listed(2, undefined)).toBe(Account.Disabled);
  });

  test("owners_and_admins_manage_an_organization", () => {
    const cases: [number | undefined, boolean][] = [
      [0, true],
      [1, true],
      [2, false],
      [3, false],
      [undefined, false],
    ];
    for (const [role, manages] of cases) {
      expect(org(role).manages(), String(role)).toBe(manages);
    }
  });
});

/// Decode `VaultUser` from Vaultwarden bytes with `serde_json::from_slice::<VaultUser>` semantics.
/// A refusal produces `err <kind>`: `syntax` for non-JSON bytes, `data` when JSON does not fit.
/// Parser wording is not pinned.
function decoded(bytes: Uint8Array): VaultUser | string {
  try {
    return VaultUser.parse(bytes);
  } catch (error) {
    if (error instanceof SerdeError) return `err ${error.kind}`;
    throw error;
  }
}

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/// A listed user with `_status` and the `Shared` role as JSON text, and more fields after `_status`.
function listedUser(status: string, role = "2", extra = ""): VaultUser | string {
  const orgs = role === "" ? "" : `,"organizations":[{"id":"o","name":"Shared","type":${role}}]`;
  return decoded(utf8(`{"id":"u","email":"u@example.com","_status":${status}${orgs}${extra}}`));
}

/// What the user decoded to, as the Rust probe printed it: `(status, enabled, roles)`, else the error.
function shown(user: VaultUser | string): string {
  if (typeof user === "string") return user;
  return JSON.stringify([user.status, user.enabled, user.organizations.map((membership) => membership.role ?? null)]);
}

describe("port", () => {
  test("vault_users_take_integers_as_serde_does", () => {
    // Accepted and refused as serde_json 1.0.157 read `VaultUser` (a probe of the Rust struct).
    const cases: [VaultUser | string, string][] = [
      [listedUser("1.0"), "err data"],
      [listedUser("1e0"), "err data"],
      [listedUser("2147483648"), "err data"],
      [listedUser("-0"), "err data"],
      [listedUser("1.5"), "err data"],
      [listedUser("0", "1.0"), "err data"],
      [listedUser("0", "9223372036854775808"), "err data"],
      [listedUser("0", "null"), "[0,true,[null]]"],
      [listedUser("1", "1"), "[1,true,[1]]"],
      [listedUser("-2147483648", ""), "[-2147483648,true,[]]"],
      [listedUser("0", "", ',"_status":1'), "err data"],
      [listedUser("0", "", ',"name":null'), "err data"],
      [listedUser("0", "", ',"userEnabled":null'), "err data"],
      [listedUser("0", "", ',"userEnabled":false'), "[0,false,[]]"],
      [decoded(utf8('{"id":"u","email":"u@example.com"}')), "err data"],
      [decoded(utf8('["u","u@example.com","x",1]')), "[1,true,[]]"],
      [decoded(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('{"id":"u","email":"u","_status":0}')])), "err syntax"],
      // Invalid UTF-8 inside an ignored field: serde_json skipped it; core's reader refuses it (accepted EDGE).
      [decoded(new Uint8Array([...utf8('{"id":"u","email":"u","x":"'), 0xff, ...utf8('","_status":0}')])), "err syntax"],
      [decoded(new Uint8Array([...utf8('{"id":"u","email":"u'), 0xff, ...utf8('","_status":0}')])), "err syntax"],
    ];
    for (const [user, expected] of cases) expect(shown(user)).toBe(expected);
    const big = listedUser("0", "9223372036854775807") as VaultUser;
    expect(big.sharedOrg()?.manages()).toBe(false);
    expect((listedUser("0", "1") as VaultUser).sharedOrg()?.manages()).toBe(true);
    expect(listedUser("0", "-9223372036854775808")).toBeInstanceOf(VaultUser);
  });
});
