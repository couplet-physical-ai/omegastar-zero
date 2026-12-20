import { describe, expect, test } from "bun:test";
import { OmzError, parseJson } from "../../core/index.ts";
import {
  type CredentialRep,
  checkNewPassword,
  credentialRep,
  generatePassword,
  label,
  MAX_LABEL,
  onlyPasswordChange,
  PASSKEY,
  PASSWORD,
  Passkey,
  policyRefusal,
  WaysIn,
} from "./credentials.ts";

function credential(id: string, kind: string): CredentialRep {
  return { id, kind, userLabel: undefined, createdDate: undefined };
}

function read(text: string): CredentialRep {
  return credentialRep(parseJson(text));
}

function caught(run: () => unknown): OmzError {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("credentials", () => {
  test("keycloak_credentials_parse_and_show_as_passkeys", () => {
    const reps = (
      JSON.parse(
        `[{"id":"p1","type":"webauthn-passwordless","userLabel":"Laptop","createdDate":1797407469808,
          "credentialData":"{}"},{"id":"pw","type":"password"}]`,
      ) as unknown[]
    ).map(credentialRep);
    const ways = WaysIn.of(reps, 0);
    expect(ways.password).toBe(true);
    expect(ways.passkeys.length).toBe(1);
    const first = ways.passkeys[0];
    if (first === undefined) throw new Error("no passkey");
    const passkey = Passkey.from(first);
    expect(passkey.id).toBe("p1");
    expect(passkey.label).toBe("Laptop");
    expect(passkey.created_at).toBe("2026-12-16T07:51:09.808Z");
    expect(passkey.last_used_at).toBeNull();
    const unnamed = Passkey.from(credential("p2", PASSKEY));
    expect([unnamed.label, unnamed.created_at]).toEqual(["Passkey", null]);
  });

  test("the_last_way_in_cannot_be_removed", () => {
    const onlyPasskey = WaysIn.of([credential("a", PASSKEY)], 0);
    const last = caught(() => onlyPasskey.checkPasskeyRemoval("a"));
    expect([last.kind, last.code]).toEqual(["conflict", "last_credential"]);
    const missing = caught(() => onlyPasskey.checkPasskeyRemoval("missing"));
    expect([missing.kind, missing.what]).toEqual(["not_found", "passkey"]);
    const two = WaysIn.of([credential("a", PASSKEY), credential("b", PASSKEY)], 0);
    expect(() => two.checkPasskeyRemoval("a")).not.toThrow();
    const withPassword = WaysIn.of([credential("a", PASSKEY), credential("p", PASSWORD)], 0);
    expect(() => withPassword.checkPasskeyRemoval("a")).not.toThrow();
    const withGoogle = WaysIn.of([credential("a", PASSKEY)], 1);
    expect(() => withGoogle.checkPasskeyRemoval("a")).not.toThrow();
  });

  test("a_password_goes_only_when_a_passkey_stays", () => {
    const none = WaysIn.of([credential("a", PASSKEY)], 0);
    const missing = caught(() => none.checkPasswordRemoval());
    expect([missing.kind, missing.what]).toEqual(["not_found", "password"]);
    const passwordOnly = WaysIn.of([credential("p", PASSWORD)], 1);
    const required = caught(() => passwordOnly.checkPasswordRemoval());
    expect([required.kind, required.code]).toEqual(["conflict", "passkey_required"]);
    const both = WaysIn.of([credential("p", PASSWORD), credential("a", PASSKEY)], 0);
    expect(() => both.checkPasswordRemoval()).not.toThrow();
  });

  test("passkey_names_are_trimmed_and_bounded", () => {
    expect(label("  Work laptop ")).toBe("Work laptop");
    const blank = caught(() => label("   "));
    expect(blank.kind).toBe("invalid");
    expect(blank.code).toBe("invalid_label");
    expect(blank.fields?.label).toBe("Use 1 to 100 characters");
    expect(label("x".repeat(MAX_LABEL))).toBe("x".repeat(MAX_LABEL));
    expect(label("é".repeat(MAX_LABEL))).toBe("é".repeat(MAX_LABEL));
    expect(() => label("x".repeat(MAX_LABEL + 1))).toThrow(OmzError);
  });

  test("new_passwords_are_not_blank", () => {
    const blank = caught(() => checkNewPassword("new", " \t"));
    expect(blank.kind).toBe("invalid");
    expect(blank.code).toBe("invalid_password");
    expect(blank.fields?.new).toBe("A new password is required");
    expect(() => checkNewPassword("new", "a")).not.toThrow();
  });

  test("a_password_keycloak_refuses_lands_on_its_field", () => {
    const refused = policyRefusal("password", OmzError.badRequest("rejected", "Password policy not met"));
    if (!(refused instanceof OmzError) || refused.kind !== "invalid") {
      throw new Error("a refused password is an invalid field");
    }
    expect(refused.code).toBe("rejected");
    expect(refused.fields?.password).toBe("Password policy not met");
    const other = policyRefusal("password", OmzError.unauthorized());
    expect(other.kind).toBe("unauthorized");
  });

  test("generated_passwords_are_long_and_unambiguous", () => {
    const first = generatePassword();
    expect(first.length).toBe(23);
    const groups = first.split("-");
    expect(groups.length).toBe(4);
    expect(groups.every((g) => g.length === 5)).toBe(true);
    expect([...first].every((c) => c === "-" || (/^[A-Za-z0-9]$/.test(c) && !"01lIoO".includes(c)))).toBe(true);
    expect(first).not.toBe(generatePassword());
    const distinct = new Set([...first].filter((c) => c !== "-"));
    expect(distinct.size > 5, `${first} draws from the whole alphabet`).toBe(true);
  });

  test("only_a_password_change_can_be_finished_by_the_server", () => {
    expect(onlyPasswordChange(["UPDATE_PASSWORD"])).toBe(true);
    expect(onlyPasswordChange([])).toBe(false);
    expect(onlyPasswordChange(["UPDATE_PASSWORD", "VERIFY_EMAIL"])).toBe(false);
  });

  // Not in the Rust suite: `createdDate` is an `i64`, so serde refuses a float such as `1.0`.
  test("credential_dates_refuse_floats_as_serde_does", () => {
    expect(read('{"id":"a","type":"password","createdDate":1797407469808}').createdDate).toBe(1797407469808);
    expect(read('{"id":"a","type":"password","createdDate":null}').createdDate).toBeUndefined();
    expect(read('{"id":"a","type":"password","createdDate":9223372036854775807}').createdDate).toBe(
      Number(9223372036854775807n),
    );
    expect(read('{"id":"a","type":"password","userLabel":null}').userLabel).toBeUndefined();
    for (const text of [
      '{"id":"a","type":"password","createdDate":1.0}',
      '{"id":"a","type":"password","createdDate":1.5}',
      '{"id":"a","type":"password","createdDate":18446744073709551615}',
      '{"id":"a","type":"password","createdDate":"1"}',
      '{"id":"a","type":"password","userLabel":5}',
      '{"type":"password"}',
      '{"id":"a"}',
      '{"id":1,"type":"password"}',
      "[]",
    ]) {
      expect(() => read(text), text).toThrow();
    }
  });
});
