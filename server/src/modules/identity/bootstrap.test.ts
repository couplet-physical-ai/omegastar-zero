import { describe, expect, test } from "bun:test";

import { jsonText, OmzError, parseJson } from "../../core/index.ts";

import {
  type RolePlan,
  clientRep,
  ignoreConflict,
  mergeProfile,
  passkeyPolicy,
  realmRep,
  redirectUris,
  rolePlan,
  rpId,
  webOrigins,
} from "./bootstrap.ts";

type Obj = Record<string, unknown>;

function obj(value: unknown): Obj {
  return value as Obj;
}

function plan(name: string, composites: string[]): RolePlan {
  return { name, composites };
}

describe("bootstrap", () => {
  test("passkeys_need_a_domain_name", () => {
    const cases: [string, string | undefined][] = [
      ["https://work.example.com", "work.example.com"],
      ["https://work.example.com:8443/", "work.example.com"],
      ["http://localhost:7555", "localhost"],
      ["https://localhost", "localhost"],
      ["http://work.example.com", undefined],
      ["https://203.0.113.7:7443", undefined],
      ["https://[2001:db8::1]:7443", undefined],
      ["not a url", undefined],
    ];
    for (const [url, want] of cases) {
      expect(rpId(url), url).toBe(want);
    }
  });

  test("the_passkey_policy_follows_the_domain", () => {
    const on = passkeyPolicy("work.example.com");
    expect(on["webAuthnPolicyPasswordlessRpId"]).toBe("work.example.com");
    expect(on["webAuthnPolicyPasswordlessPasskeysEnabled"]).toBe(true);
    expect(on["webAuthnPolicyPasswordlessMediation"]).toBe("conditional");
    expect(on["webAuthnPolicyPasswordlessResidentKey"]).toBe("required");
    expect(on["webAuthnPolicyPasswordlessUserVerificationRequirement"]).toBe("required");
    const off = passkeyPolicy(undefined);
    expect(off["webAuthnPolicyPasswordlessRpId"]).toBe("");
    expect(off["webAuthnPolicyPasswordlessPasskeysEnabled"]).toBe(false);
  });

  test("web_origins_are_the_public_origin", () => {
    expect(webOrigins("https://work.example.com/")).toEqual(["https://work.example.com", "+"]);
    expect(webOrigins("https://203.0.113.7:7443")).toEqual(["https://203.0.113.7:7443", "+"]);
    expect(webOrigins("nonsense")).toEqual(["+"]);
  });

  test("only_conflicts_are_ignored", async () => {
    await ignoreConflict(Promise.resolve(1));
    const exists = OmzError.conflict("already_exists", "exists");
    await ignoreConflict(Promise.reject(exists));
    const other = OmzError.domain(502, "keycloak_error", "down", "");
    const failed = await ignoreConflict(Promise.reject(other)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(OmzError);
    expect((failed as OmzError).kind).toBe("domain");
    expect((failed as OmzError).code).toBe("keycloak_error");
    const missing = await ignoreConflict(Promise.reject(OmzError.notFound("role"))).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(missing).toBeInstanceOf(OmzError);
    expect((missing as OmzError).kind).toBe("not_found");
  });

  test("roles_nest_per_module_and_admin_takes_every_admin_role", () => {
    expect(rolePlan(["people", "chat"])).toEqual([
      plan("people:read", []),
      plan("people:write", ["people:read"]),
      plan("people:admin", ["people:write", "people:read"]),
      plan("chat:read", []),
      plan("chat:write", ["chat:read"]),
      plan("chat:admin", ["chat:write", "chat:read"]),
      plan("admin", ["people:admin", "chat:admin"]),
      plan("member", ["people:read", "chat:read", "chat:write"]),
      plan("guest", ["people:read", "chat:read", "chat:write"]),
    ]);
  });

  test("members_and_guests_get_fixed_sets_of_present_modules", () => {
    const ids = [
      "access",
      "people",
      "connections",
      "passwords",
      "chat",
      "docs",
      "notify",
      "meet",
      "platform",
    ];
    const roles = rolePlan(ids);
    const composites = (name: string): string[] => {
      const role = roles.find((r) => r.name === name);
      if (role === undefined) throw new Error(`no role ${name}`);
      return [...role.composites];
    };
    expect(composites("member")).toEqual([
      "people:read",
      "connections:read",
      "passwords:read",
      "passwords:write",
      "chat:read",
      "chat:write",
      "docs:read",
      "docs:write",
      "notify:read",
      "notify:write",
      "meet:read",
      "meet:write",
    ]);
    expect(composites("guest")).toEqual([
      "people:read",
      "chat:read",
      "chat:write",
      "notify:read",
      "notify:write",
    ]);
    expect(composites("admin").length).toBe(ids.length);
    const partial = rolePlan(["docs", "access"]);
    const member = partial.find((role) => role.name === "member");
    expect(member?.composites).toEqual(["docs:read", "docs:write"]);
    const guest = partial.find((role) => role.name === "guest");
    expect(guest?.composites).toEqual([]);
  });

  test("secondary_emails_are_many_and_only_admins_edit_them", () => {
    const merged = obj(mergeProfile({ attributes: [] }));
    const attributes = merged["attributes"] as Obj[];
    const find = (name: string): Obj => {
      const found = attributes.find((a) => a["name"] === name);
      if (found === undefined) throw new Error(`no attribute ${name}`);
      return found;
    };
    expect(find("secondary_emails")["multivalued"]).toEqual(true);
    expect(obj(find("secondary_emails")["permissions"])["edit"]).toEqual(["admin"]);
    expect(find("photo_version")["multivalued"]).toEqual(false);
  });

  test("profile_gains_attributes_once_and_names_become_optional", () => {
    const start = {
      attributes: [
        { name: "username" },
        { name: "firstName", required: { roles: ["user"] } },
        { name: "lastName", required: { roles: ["user"] } },
        { name: "email", required: { roles: ["user"] } },
        { name: "title", displayName: "Job" },
      ],
      groups: [],
    };
    const merged = obj(mergeProfile(start));
    expect(merged["unmanagedAttributePolicy"]).toEqual("ENABLED");
    const attributes = merged["attributes"] as Obj[];
    const names = attributes.map((a) => a["name"]);
    expect(names).toEqual([
      "username",
      "firstName",
      "lastName",
      "email",
      "title",
      "department",
      "manager_id",
      "phone",
      "location",
      "timezone",
      "pronouns",
      "photo_version",
      "secondary_emails",
    ]);
    expect(Object.hasOwn(attributes[1] as Obj, "required")).toBe(false);
    expect(Object.hasOwn(attributes[2] as Obj, "required")).toBe(false);
    expect(obj(attributes[3])["required"]).toEqual({ roles: ["user"] });
    expect(obj(attributes[4])["displayName"]).toEqual("Job");
    expect(obj(obj(attributes[5])["permissions"])["edit"]).toEqual(["admin"]);
    expect(obj(obj(attributes[7])["permissions"])["edit"]).toEqual(["admin", "user"]);
    expect(mergeProfile(structuredClone(merged))).toEqual(merged);
    expect((obj(mergeProfile({}))["attributes"] as unknown[]).length).toBe(9);
    expect(mergeProfile("odd")).toEqual("odd");
    expect(obj(mergeProfile({ attributes: 1 }))["attributes"]).toEqual(1);
  });

  test("redirects_follow_the_public_url", () => {
    expect(redirectUris("https://work.example.com")).toEqual([
      "https://work.example.com/api/auth/callback",
      "/api/auth/callback",
    ]);
    expect(redirectUris(undefined)).toEqual(["/api/auth/callback"]);
    const client = clientRep("s3cret", "https://work.example.com");
    expect(client["rootUrl"]).toEqual("https://work.example.com");
    expect(client["secret"]).toEqual("s3cret");
    expect(clientRep("s", undefined)["rootUrl"]).toEqual("");
  });

  test("realm_frontend_url_is_the_public_url_under_kc", () => {
    const rep = realmRep("omz", "https://work.example.com");
    expect(rep["realm"]).toEqual("omz");
    expect(obj(rep["attributes"])["frontendUrl"]).toEqual("https://work.example.com/kc");
    expect(Object.hasOwn(realmRep("omz", undefined), "attributes")).toBe(false);
  });

  // This case is not in the Rust suite.
  // Profile serialization preserves serde_json's number text, including `255.0`.
  // It sorts keys, and merging leaves the input unchanged.
  test("profile_numbers_go_back_as_keycloak_wrote_them", () => {
    const text = '{"attributes":[{"name":"email","validations":{"length":{"max":255.0,"min":3}}}],"b":1e-7}';
    const input = parseJson(text);
    const merged = mergeProfile(input);
    expect(jsonText(input)).toBe(text);
    const out = jsonText(merged);
    expect(out).toContain('{"name":"email","validations":{"length":{"max":255.0,"min":3}}}');
    expect(out).toContain('"b":1e-7');
    expect(out.endsWith('"unmanagedAttributePolicy":"ENABLED"}')).toBe(true);
  });
});
