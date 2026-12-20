// Every access, security, flow, and HTTP handler is checked through the module routes.
// This suite checks error precedence.
// axum extracts `State`, `HeaderMap`, and `Actor` without rejecting.
// It then checks `Path`, `Query`, and `Json` in order, returning the first rejection.

// Handler checks follow source order: caller, validation, database, then Keycloak.
// Caller checks use `actor.require` and `actor.person()`.
// Cases trigger two errors.
// They check which response the Rust server returns.

// Without a database, requests reaching PostgreSQL or Keycloak get 503 `not_ready`.
// With a database, the fake Keycloak returns 500 to every request.
// The server maps that to 502 `keycloak_error`.
// Earlier validation errors remain visible.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Actor, AppState, Config, Db, type OmzEnv, Secret } from "../../core/index.ts";
import { moduleApp, testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import { authenticator } from "./auth.ts";
import { spec } from "./index.ts";
import { TempDb, serve } from "./testing.ts";

const ADA = "0190b5a0-0000-7000-8000-000000000001";
const BOB = "0190b5a0-0000-7000-8000-000000000002";
const BAD = "not-a-uuid";
const ACCESS = "/api/v1/access";

const anonymous = Actor.anonymous();
const member = Actor.user({ id: ADA, email: "ada@example.com", roles: ["member"] });
const reader = Actor.user({ id: ADA, email: "ada@example.com", roles: ["member", "access:read"] });
const peopleReader = Actor.user({ id: ADA, email: "ada@example.com", roles: ["people:read"] });
const admin = Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] });
const key = Actor.apiKey({ key_id: BOB, owner: ADA, scopes: ["access:read"] });

/// The module's routes with a caller that each request may change.
interface Routes {
  app: Hono<OmzEnv>;
  state: AppState;
  as(actor: Actor): Routes;
}

function routes(config?: Config): Routes {
  let current = anonymous;
  const options = config === undefined ? {} : { config };
  const state = testState([spec()], { ...options, authenticator: () => Promise.resolve(current) });
  const made: Routes = {
    app: moduleApp(state, [spec()]),
    state,
    as(actor: Actor): Routes {
      current = actor;
      return made;
    },
  };
  return made;
}

/// The body of one request: JSON (with its content type), raw text with or without a content type, or none.
type Body = { json: unknown } | { raw: string; type?: string } | undefined;

const malformed: Body = { raw: "{", type: "application/json" };
const untyped: Body = { raw: "{}" };

/// The status and error code (empty when the answer is not the JSON error shape).
async function ask(
  r: Routes,
  method: string,
  path: string,
  body?: Body,
  headers: Record<string, string> = {},
): Promise<[number, string]> {
  const init: RequestInit = { method, headers: { ...headers } };
  if (body !== undefined) {
    if ("json" in body) {
      init.headers = { ...headers, "content-type": "application/json" };
      init.body = JSON.stringify(body.json);
    } else {
      if (body.type !== undefined) init.headers = { ...headers, "content-type": body.type };
      init.body = body.raw;
    }
  }
  const response = await r.app.request(path, init);
  const text = await response.text();
  let code = "";
  try {
    code = (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? "";
  } catch {
    code = "";
  }
  return [response.status, code];
}

/// The error message of one request.
async function message(r: Routes, method: string, path: string): Promise<string> {
  const response = await r.app.request(path, { method });
  return ((await response.json()) as { error: { message: string } }).error.message;
}

/// A Keycloak that answers 500 to everything, on a free local port.
function keycloakDown(): string {
  const down = new Hono();
  down.all("*", (c) => c.text("down", 500));
  return `${serve(down as unknown as Hono<OmzEnv>)}/kc`;
}

function downConfig(): Config {
  const config = Config.default();
  config.keycloak = { url: keycloakDown(), adminUser: "admin", adminPassword: new Secret("pw") };
  return config;
}

describe("access precedence", () => {
  test("list_permissions_requires_read", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/permissions`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/permissions`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/permissions`)).toEqual([200, ""]);
  });

  test("list_roles_checks_the_caller_before_keycloak", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/roles`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/roles`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/roles`)).toEqual([503, "not_ready"]);
  });

  test("create_role_reads_the_body_then_the_caller_then_the_name", async () => {
    const r = routes();
    const path = `${ACCESS}/roles`;
    expect(await ask(r.as(anonymous), "POST", path, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(anonymous), "POST", path, malformed)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(member), "POST", path, { json: { name: "ops" } })).toEqual([422, "invalid_body"]);
    const badName = { json: { name: "Bad Name", permissions: [] } };
    expect(await ask(r.as(member), "POST", path, badName)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "POST", path, badName)).toEqual([400, "invalid_role_name"]);
    const unknown = { json: { name: "ops", permissions: ["nope:read"] } };
    expect(await ask(r.as(admin), "POST", path, unknown)).toEqual([400, "unknown_permission"]);
    const good = { json: { name: "ops", permissions: ["access:read"] } };
    expect(await ask(r.as(admin), "POST", path, good)).toEqual([503, "not_ready"]);
  });

  test("update_role_reads_path_and_body_then_the_caller_then_the_kind", async () => {
    const r = routes();
    // Path<String> rejects invalid UTF-8 before Json looks at the content type.
    expect(await ask(r.as(anonymous), "PUT", `${ACCESS}/roles/%FF`, untyped)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "PUT", `${ACCESS}/roles/ops`, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(member), "PUT", `${ACCESS}/roles/ops`, malformed)).toEqual([400, "bad_request"]);
    const unknown = { json: { permissions: ["nope:read"] } };
    expect(await ask(r.as(member), "PUT", `${ACCESS}/roles/admin`, unknown)).toEqual([403, "forbidden"]);
    // A built-in role is 409 before its permissions are checked.
    expect(await ask(r.as(admin), "PUT", `${ACCESS}/roles/admin`, unknown)).toEqual([409, "builtin_role"]);
    expect(await ask(r.as(admin), "PUT", `${ACCESS}/roles/ops`, unknown)).toEqual([400, "unknown_permission"]);
    const good = { json: { permissions: ["access:read"] } };
    expect(await ask(r.as(admin), "PUT", `${ACCESS}/roles/ops`, good)).toEqual([503, "not_ready"]);
  });

  test("delete_role_reads_the_path_then_the_caller_then_the_kind", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "DELETE", `${ACCESS}/roles/%FF`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(member), "DELETE", `${ACCESS}/roles/member`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "DELETE", `${ACCESS}/roles/member`)).toEqual([400, "builtin_role"]);
    expect(await ask(r.as(admin), "DELETE", `${ACCESS}/roles/ops`)).toEqual([503, "not_ready"]);
  });

  test("user_roles_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users/${BAD}/roles`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users/${BOB}/roles`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/users/${BOB}/roles`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/users/${BOB}/roles`)).toEqual([503, "not_ready"]);
  });

  test("set_user_roles_reads_path_then_body_then_the_caller_then_the_roles", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "PUT", `${ACCESS}/users/${BAD}/roles`, untyped)).toEqual([400, "bad_request"]);
    const path = `${ACCESS}/users/${BOB}/roles`;
    expect(await ask(r.as(anonymous), "PUT", path, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(member), "PUT", path, { json: {} })).toEqual([422, "invalid_body"]);
    const internal = { json: { roles: ["offline_access"] } };
    expect(await ask(r.as(member), "PUT", path, internal)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "PUT", path, internal)).toEqual([400, "invalid_role"]);
    expect(await ask(r.as(admin), "PUT", path, { json: { roles: ["member"] } })).toEqual([503, "not_ready"]);
  });

  test("list_users_reads_the_query_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users?max=x`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users?first=-1`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users?max=5`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/users?max=5`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/users?max=5`)).toEqual([503, "not_ready"]);
  });

  test("list_groups_falls_back_to_people_read", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/groups`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/groups`)).toEqual([403, "forbidden"]);
    // The refusal names the fallback permission, as `actor.require(PEOPLE_READ)` did.
    expect(await message(r.as(member), "GET", `${ACCESS}/groups`)).toContain("people:read");
    expect(await ask(r.as(peopleReader), "GET", `${ACCESS}/groups`)).toEqual([503, "not_ready"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/groups`)).toEqual([503, "not_ready"]);
  });

  test("create_group_reads_the_body_then_the_caller_then_the_name", async () => {
    const r = routes();
    const path = `${ACCESS}/groups`;
    expect(await ask(r.as(anonymous), "POST", path, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(anonymous), "POST", path, { json: { parent_id: BAD, name: "x" } })).toEqual([
      422,
      "invalid_body",
    ]);
    expect(await ask(r.as(member), "POST", path, { json: { name: " " } })).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "POST", path, { json: { name: " " } })).toEqual([400, "invalid_group_name"]);
    expect(await ask(r.as(admin), "POST", path, { json: { name: "a/b" } })).toEqual([400, "invalid_group_name"]);
    expect(await ask(r.as(admin), "POST", path, { json: { name: "ops" } })).toEqual([503, "not_ready"]);
  });

  test("delete_group_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "DELETE", `${ACCESS}/groups/${BAD}`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "DELETE", `${ACCESS}/groups/${BOB}`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(reader), "DELETE", `${ACCESS}/groups/${BOB}`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "DELETE", `${ACCESS}/groups/${BOB}`)).toEqual([503, "not_ready"]);
  });

  test("group_members_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/groups/${BAD}/members`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/groups/${BOB}/members`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/groups/${BOB}/members`)).toEqual([503, "not_ready"]);
  });

  for (const method of ["PUT", "DELETE"]) {
    const name = method === "PUT" ? "add_member" : "remove_member";
    test(`${name}_reads_both_path_ids_before_the_caller`, async () => {
      const r = routes();
      expect(await ask(r.as(anonymous), method, `${ACCESS}/groups/${BAD}/members/${BAD}`)).toEqual([
        400,
        "bad_request",
      ]);
      expect(await ask(r.as(anonymous), method, `${ACCESS}/groups/${BOB}/members/${BAD}`)).toEqual([
        400,
        "bad_request",
      ]);
      expect(await ask(r.as(anonymous), method, `${ACCESS}/groups/${BOB}/members/${ADA}`)).toEqual([
        401,
        "unauthorized",
      ]);
      expect(await ask(r.as(reader), method, `${ACCESS}/groups/${BOB}/members/${ADA}`)).toEqual([403, "forbidden"]);
      expect(await ask(r.as(admin), method, `${ACCESS}/groups/${BOB}/members/${ADA}`)).toEqual([503, "not_ready"]);
    });
  }

  test("group_roles_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/groups/${BAD}/roles`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/groups/${BOB}/roles`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/groups/${BOB}/roles`)).toEqual([503, "not_ready"]);
  });

  test("set_group_roles_reads_path_then_body_then_the_caller_then_the_roles", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "PUT", `${ACCESS}/groups/${BAD}/roles`, malformed)).toEqual([
      400,
      "bad_request",
    ]);
    const path = `${ACCESS}/groups/${BOB}/roles`;
    expect(await ask(r.as(anonymous), "PUT", path, untyped)).toEqual([415, "unsupported_media_type"]);
    const internal = { json: { roles: ["uma_authorization"] } };
    expect(await ask(r.as(anonymous), "PUT", path, internal)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(reader), "PUT", path, internal)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "PUT", path, internal)).toEqual([400, "invalid_role"]);
    expect(await ask(r.as(admin), "PUT", path, { json: { roles: [] } })).toEqual([503, "not_ready"]);
  });
});

describe("security precedence", () => {
  test("get_security_needs_a_person_before_keycloak", async () => {
    const r = routes();
    for (const actor of [anonymous, Actor.setup(), Actor.localRoot()]) {
      expect(await ask(r.as(actor), "GET", "/api/me/security")).toEqual([401, "unauthorized"]);
    }
    expect(await ask(r.as(key), "GET", "/api/me/security")).toEqual([503, "not_ready"]);
  });

  test("list_passkeys_reads_the_query_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", "/api/me/passkeys?limit=x")).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "GET", "/api/me/passkeys?limit=5&cursor=x")).toEqual([401, "unauthorized"]);
    // The cursor is read after Keycloak answered.
    expect(await ask(r.as(member), "GET", "/api/me/passkeys?cursor=x")).toEqual([503, "not_ready"]);
  });

  test("rename_passkey_reads_path_and_body_then_the_caller_then_the_label", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "PATCH", "/api/me/passkeys/%FF", untyped)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "PATCH", "/api/me/passkeys/p1", untyped)).toEqual([
      415,
      "unsupported_media_type",
    ]);
    expect(await ask(r.as(anonymous), "PATCH", "/api/me/passkeys/p1", { json: {} })).toEqual([422, "invalid_body"]);
    const blank = { json: { label: " " } };
    expect(await ask(r.as(anonymous), "PATCH", "/api/me/passkeys/p1", blank)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "PATCH", "/api/me/passkeys/p1", blank)).toEqual([400, "invalid_label"]);
    expect(await ask(r.as(member), "PATCH", "/api/me/passkeys/p1", { json: { label: "Laptop" } })).toEqual([
      503,
      "not_ready",
    ]);
  });

  test("delete_passkey_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "DELETE", "/api/me/passkeys/%FF")).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "DELETE", "/api/me/passkeys/p1")).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "DELETE", "/api/me/passkeys/p1")).toEqual([503, "not_ready"]);
  });

  test("set_password_reads_the_body_then_the_caller_then_the_password", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "POST", "/api/me/password", untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(anonymous), "POST", "/api/me/password", malformed)).toEqual([400, "bad_request"]);
    const blank = { json: { new: "\t" } };
    expect(await ask(r.as(anonymous), "POST", "/api/me/password", blank)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "POST", "/api/me/password", blank)).toEqual([400, "invalid_password"]);
    expect(await ask(r.as(member), "POST", "/api/me/password", { json: { new: "long enough pw 1" } })).toEqual([
      503,
      "not_ready",
    ]);
  });

  test("remove_password_needs_a_person_before_keycloak", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "DELETE", "/api/me/password")).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "DELETE", "/api/me/password")).toEqual([503, "not_ready"]);
  });

  test("user_security_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users/${BAD}/security`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "GET", `${ACCESS}/users/${BOB}/security`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", `${ACCESS}/users/${BOB}/security`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(reader), "GET", `${ACCESS}/users/${BOB}/security`)).toEqual([503, "not_ready"]);
  });

  test("reset_password_reads_path_then_body_then_the_caller_then_the_password", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "POST", `${ACCESS}/users/${BAD}/password`, untyped)).toEqual([
      400,
      "bad_request",
    ]);
    const path = `${ACCESS}/users/${BOB}/password`;
    expect(await ask(r.as(anonymous), "POST", path, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(member), "POST", path, { json: { temporary: "yes" } })).toEqual([422, "invalid_body"]);
    const blank = { json: { password: " " } };
    expect(await ask(r.as(anonymous), "POST", path, blank)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(reader), "POST", path, blank)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "POST", path, blank)).toEqual([400, "invalid_password"]);
    expect(await ask(r.as(admin), "POST", path, { json: {} })).toEqual([503, "not_ready"]);
  });

  test("clear_passkeys_reads_the_path_before_the_caller", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "DELETE", `${ACCESS}/users/${BAD}/passkeys`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "DELETE", `${ACCESS}/users/${BOB}/passkeys`)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(reader), "DELETE", `${ACCESS}/users/${BOB}/passkeys`)).toEqual([403, "forbidden"]);
    expect(await ask(r.as(admin), "DELETE", `${ACCESS}/users/${BOB}/passkeys`)).toEqual([503, "not_ready"]);
  });
});

describe("flows precedence", () => {
  test("passkey_start_reads_the_query_then_the_return_path_then_the_database", async () => {
    const r = routes();
    expect(await ask(r, "GET", "/api/auth/passkey/start?return=/a&return=//b")).toEqual([400, "bad_request"]);
    expect(await ask(r, "GET", "/api/auth/passkey/start?return=//evil.example")).toEqual([400, "invalid_return"]);
    expect(await ask(r, "GET", "/api/auth/passkey/start?return=/people")).toEqual([503, "not_ready"]);
  });

  test("passkey_register_reads_the_body_then_the_caller_then_the_return_path", async () => {
    const r = routes();
    const path = "/api/me/passkeys/register";
    expect(await ask(r.as(anonymous), "POST", path, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(anonymous), "POST", path, { json: { return: 7 } })).toEqual([422, "invalid_body"]);
    const outside = { json: { return: "https://evil.example" } };
    expect(await ask(r.as(anonymous), "POST", path, outside)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "POST", path, outside)).toEqual([400, "invalid_return"]);
    expect(await ask(r.as(member), "POST", path, { json: {} })).toEqual([503, "not_ready"]);
  });

  test("handoff_create_reads_the_body_before_the_database", async () => {
    const r = routes();
    expect(await ask(r, "POST", "/api/auth/handoff", untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r, "POST", "/api/auth/handoff", { json: { method: "fax" } })).toEqual([422, "invalid_body"]);
    expect(await ask(r, "POST", "/api/auth/handoff", { json: { method: 1 } })).toEqual([400, "bad_request"]);
    expect(await ask(r, "POST", "/api/auth/handoff", { json: { method: "google" } })).toEqual([503, "not_ready"]);
  });

  test("handoff_open_reads_the_path_before_the_database", async () => {
    const r = routes();
    expect(await ask(r, "GET", `/api/auth/handoff/${BAD}/open`)).toEqual([400, "bad_request"]);
    expect(await ask(r, "GET", `/api/auth/handoff/${BOB}/open`)).toEqual([503, "not_ready"]);
  });

  test("handoff_claim_reads_path_then_body_before_the_database", async () => {
    const r = routes();
    expect(await ask(r, "POST", `/api/auth/handoff/${BAD}/claim`, untyped)).toEqual([400, "bad_request"]);
    expect(await ask(r, "POST", `/api/auth/handoff/${BOB}/claim`, untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r, "POST", `/api/auth/handoff/${BOB}/claim`, { json: {} })).toEqual([422, "invalid_body"]);
    expect(await ask(r, "POST", `/api/auth/handoff/${BOB}/claim`, { json: { poll_token: "t" } })).toEqual([
      503,
      "not_ready",
    ]);
  });
});

describe("http precedence", () => {
  test("login_reads_the_body_before_the_database", async () => {
    const r = routes();
    expect(await ask(r, "POST", "/api/auth/login", untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r, "POST", "/api/auth/login", malformed)).toEqual([400, "bad_request"]);
    expect(await ask(r, "POST", "/api/auth/login", { json: { email: "a@example.com" } })).toEqual([
      422,
      "invalid_body",
    ]);
    expect(await ask(r, "POST", "/api/auth/login", { json: { email: "a@example.com", password: "p" } })).toEqual([
      503,
      "not_ready",
    ]);
  });

  test("logout_touches_the_database_only_for_a_session", async () => {
    const r = routes();
    expect(await ask(r, "POST", "/api/auth/logout")).toEqual([204, ""]);
    expect(await ask(r, "POST", "/api/auth/logout", undefined, { cookie: "omz_session=omz_s_x" })).toEqual([
      503,
      "not_ready",
    ]);
  });

  test("get_me_needs_a_person", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", "/api/me")).toEqual([401, "unauthorized"]);
  });

  test("providers_answer_without_a_database", async () => {
    expect(await ask(routes(), "GET", "/api/auth/providers")).toEqual([200, ""]);
  });

  test("google_start_reads_the_query_then_the_return_path_then_the_database", async () => {
    const r = routes();
    expect(await ask(r, "GET", "/api/auth/google/start?return=/a&return=/b")).toEqual([400, "bad_request"]);
    expect(await ask(r, "GET", "/api/auth/google/start?return=x")).toEqual([400, "invalid_return"]);
    expect(await ask(r, "GET", "/api/auth/google/start")).toEqual([503, "not_ready"]);
  });

  test("callback_reads_the_query_then_redirects_without_a_state", async () => {
    const r = routes();
    expect(await ask(r, "GET", "/api/auth/callback?state=a&state=b")).toEqual([400, "bad_request"]);
    // Without a state, the redirect comes before the database is needed.
    expect(await ask(r, "GET", "/api/auth/callback?error=access_denied")).toEqual([303, ""]);
    expect(await ask(r, "GET", "/api/auth/callback?state=s&code=c")).toEqual([503, "not_ready"]);
  });

  test("keys_need_a_person_before_the_database", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "GET", "/api/keys")).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "GET", "/api/keys")).toEqual([503, "not_ready"]);
  });

  test("create_key_reads_the_body_then_the_caller_then_name_and_scopes", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "POST", "/api/keys", untyped)).toEqual([415, "unsupported_media_type"]);
    expect(await ask(r.as(anonymous), "POST", "/api/keys", { json: {} })).toEqual([422, "invalid_body"]);
    const blank = { json: { name: " " } };
    expect(await ask(r.as(anonymous), "POST", "/api/keys", blank)).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "POST", "/api/keys", blank)).toEqual([400, "invalid_name"]);
    expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: "ci", scopes: [] } })).toEqual([
      400,
      "invalid_scopes",
    ]);
    expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: "ci", scopes: ["nope:read"] } })).toEqual([
      400,
      "invalid_scopes",
    ]);
    expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: "ci", scopes: ["access:read"] } })).toEqual([
      403,
      "forbidden",
    ]);
    expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: "ci" } })).toEqual([503, "not_ready"]);
  });

  test("delete_key_reads_the_path_then_the_database_and_never_asks_for_a_person", async () => {
    const r = routes();
    expect(await ask(r.as(anonymous), "DELETE", `/api/keys/${BAD}`)).toEqual([400, "bad_request"]);
    expect(await ask(r.as(anonymous), "DELETE", `/api/keys/${BOB}`)).toEqual([503, "not_ready"]);
  });
});

/// Returns the request status and error code, followed by sorted field names from the error.
/// When `error.fields` is empty, names come from `keys` and `field` if the message mentions them.
/// Returns `null` for field names when `field` is `null`; v0.2.5 named no field.
/// The exact wording is not asserted.
async function full(
  r: Routes,
  method: string,
  path: string,
  field: string | null,
  body?: Body,
  keys: string[] = [],
): Promise<[number, string, string[] | null]> {
  const init: RequestInit = { method };
  if (body !== undefined && "raw" in body) {
    init.body = body.raw;
    if (body.type !== undefined) init.headers = { "content-type": body.type };
  } else if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body.json);
  }
  const response = await r.app.request(path, init);
  const { error } = (await response.json()) as {
    error: { code: string; message: string; fields?: Record<string, string> };
  };
  if (field === null) return [response.status, error.code, null];
  const listed = Object.keys(error.fields ?? {});
  const named =
    listed.length > 0
      ? listed
      : [...new Set([...keys, field])].filter((name) => new RegExp(`\\b${name}\\b`).test(error.message));
  return [response.status, error.code, named.toSorted()];
}

describe("rejection texts", () => {
  test("the_winning_rejection_is_axum_s_text", async () => {
    // Which rejection wins, with its status, code and the field it names.
    const r = routes().as(anonymous);
    expect(await full(r, "POST", "/api/keys", null, untyped)).toEqual([415, "unsupported_media_type", null]);
    expect(await full(r, "POST", "/api/keys", null, malformed)).toEqual([400, "bad_request", null]);
    expect(await full(r, "POST", "/api/keys", "name", { json: { scopes: null } }, ["name", "scopes"])).toEqual([
      422,
      "invalid_body",
      ["name"],
    ]);
    expect(await full(r, "POST", "/api/keys", null, { json: [] })).toEqual([422, "invalid_body", null]);
    expect(await full(r, "GET", `${ACCESS}/users?max=x`, "max", undefined, ["search", "first", "max"])).toEqual([
      400,
      "bad_request",
      ["max"],
    ]);
    expect(await full(r, "GET", "/api/auth/google/start?return=/a&return=/b", "return")).toEqual([
      400,
      "bad_request",
      ["return"],
    ]);
    expect(await full(r, "PUT", `${ACCESS}/roles/%FF`, "name", untyped)).toEqual([400, "bad_request", ["name"]]);
    expect(await full(r, "PUT", `${ACCESS}/users/${BAD}/roles`, "id", untyped)).toEqual([400, "bad_request", ["id"]]);
  });

  test("handler_checks_stay_in_the_handler", async () => {
    // serde only types the fields: lengths, blanks and formats are the handler's domain errors, after the caller.
    const r = routes();
    const long = "x".repeat(101);
    expect(await ask(r.as(anonymous), "POST", "/api/keys", { json: { name: long } })).toEqual([401, "unauthorized"]);
    expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: long } })).toEqual([400, "invalid_name"]);
    expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: "x".repeat(100) } })).toEqual([
      503,
      "not_ready",
    ]);
    expect(await ask(r.as(member), "PATCH", "/api/me/passkeys/p1", { json: { label: long } })).toEqual([
      400,
      "invalid_label",
    ]);
    const tooLong = { json: { name: "a".repeat(64), permissions: [] } };
    expect(await ask(r.as(admin), "POST", `${ACCESS}/roles`, tooLong)).toEqual([400, "invalid_role_name"]);
    expect(await ask(r.as(admin), "POST", `${ACCESS}/roles`, { json: { name: "", permissions: [] } })).toEqual([
      400,
      "invalid_role_name",
    ]);
    expect(await ask(r.as(admin), "POST", `${ACCESS}/groups`, { json: { name: "" } })).toEqual([
      400,
      "invalid_group_name",
    ]);
    expect(await ask(r.as(member), "POST", "/api/me/password", { json: { new: "" } })).toEqual([
      400,
      "invalid_password",
    ]);
    expect(await ask(r.as(member), "POST", "/api/me/passkeys/register", { json: { return: "" } })).toEqual([
      400,
      "invalid_return",
    ]);
    // Any uuid form `Uuid::parse_str` reads gets past the body; only the database is missing.
    expect(
      await ask(r.as(admin), "POST", `${ACCESS}/groups`, { json: { name: "ops", parent_id: BOB.replaceAll("-", "") } }),
    ).toEqual([503, "not_ready"]);
    // `limit=0` and huge limits are clamped by the handler, not refused.
    expect(await ask(r.as(member), "GET", "/api/me/passkeys?limit=0")).toEqual([503, "not_ready"]);
    expect(await ask(r.as(member), "GET", "/api/me/passkeys?limit=18446744073709551615")).toEqual([503, "not_ready"]);
  });
});

describe("precedence with a database and Keycloak down", () => {
  test("validation_comes_before_keycloak", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const r = routes(downConfig());
    await r.state.attachDb(await Db.connect(db.url));
    try {
      // Keycloak is down: a request that gets that far fails there.
      expect(await ask(r.as(admin), "GET", `${ACCESS}/roles`)).toEqual([502, "keycloak_error"]);
      expect(await ask(r.as(admin), "GET", `${ACCESS}/users?max=5`)).toEqual([502, "keycloak_error"]);

      expect(await ask(r.as(admin), "POST", `${ACCESS}/roles`, { json: { name: "admin", permissions: [] } })).toEqual(
        [400, "invalid_role_name"],
      );
      const unknown = { json: { permissions: ["nope:read"] } };
      expect(await ask(r.as(admin), "PUT", `${ACCESS}/roles/member`, unknown)).toEqual([409, "builtin_role"]);
      expect(await ask(r.as(admin), "PUT", `${ACCESS}/roles/ops`, unknown)).toEqual([400, "unknown_permission"]);
      expect(await ask(r.as(admin), "DELETE", `${ACCESS}/roles/guest`)).toEqual([400, "builtin_role"]);
      const internal = { json: { roles: ["offline_access"] } };
      expect(await ask(r.as(admin), "PUT", `${ACCESS}/users/${BOB}/roles`, internal)).toEqual([400, "invalid_role"]);
      expect(await ask(r.as(admin), "PUT", `${ACCESS}/groups/${BOB}/roles`, internal)).toEqual([400, "invalid_role"]);
      expect(await ask(r.as(admin), "POST", `${ACCESS}/groups`, { json: { name: "a/b" } })).toEqual([
        400,
        "invalid_group_name",
      ]);
      expect(await ask(r.as(admin), "POST", `${ACCESS}/users/${BOB}/password`, { json: { password: "" } })).toEqual([
        400,
        "invalid_password",
      ]);
      expect(await ask(r.as(member), "POST", "/api/me/password", { json: { new: " " } })).toEqual([
        400,
        "invalid_password",
      ]);
      expect(await ask(r.as(member), "PATCH", "/api/me/passkeys/p1", { json: { label: "" } })).toEqual([
        400,
        "invalid_label",
      ]);
      // The caller comes before Keycloak, too.
      expect(await ask(r.as(member), "GET", `${ACCESS}/users/${BOB}/security`)).toEqual([403, "forbidden"]);
      expect(await ask(r.as(anonymous), "GET", "/api/me/security")).toEqual([401, "unauthorized"]);
      // A cursor the server did not make is noticed only after Keycloak answered.
      expect(await ask(r.as(member), "GET", "/api/me/passkeys?cursor=x")).toEqual([502, "keycloak_error"]);
    } finally {
      await r.state.db().close();
    }
  });

  test("database_checks_come_in_handler_order", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const r = routes(downConfig());
    await r.state.attachDb(await Db.connect(db.url));
    try {
      // A missing return path is checked before passkeys are known to be off.
      expect(await ask(r.as(member), "POST", "/api/me/passkeys/register", { json: { return: "x" } })).toEqual([
        400,
        "invalid_return",
      ]);
      expect(await ask(r.as(member), "POST", "/api/me/passkeys/register", { json: {} })).toEqual([
        409,
        "passkeys_unavailable",
      ]);
      expect(await ask(r, "POST", "/api/auth/handoff", { json: { method: "passkey" } })).toEqual([
        409,
        "passkeys_unavailable",
      ]);
      expect(await ask(r, "POST", "/api/auth/handoff", { json: { method: "google" } })).toEqual([
        409,
        "google_unavailable",
      ]);
      // An unknown login state is refused before Keycloak is asked for tokens.
      expect(await ask(r, "GET", "/api/auth/callback?state=s&code=c")).toEqual([400, "invalid_login_state"]);
      // Unknown handoffs: a page for the browser, 404 for the app.
      expect(await ask(r, "GET", `/api/auth/handoff/${BOB}/open`)).toEqual([410, ""]);
      expect(await ask(r, "POST", `/api/auth/handoff/${BOB}/claim`, { json: { poll_token: "t" } })).toEqual([
        404,
        "not_found",
      ]);
      // delete_key never asks who the caller is: an unknown key is 404 even for anonymous callers.
      expect(await ask(r.as(anonymous), "DELETE", `/api/keys/${BOB}`)).toEqual([404, "not_found"]);
      // create_key checks the scopes before it writes.
      expect(await ask(r.as(member), "POST", "/api/keys", { json: { name: "ci", scopes: ["admin"] } })).toEqual([
        403,
        "forbidden",
      ]);
    } finally {
      await r.state.db().close();
    }
  });
});

describe("precedence through the server's layers", () => {
  test("a_bad_credential_is_refused_before_the_extractors", async () => {
    const state = new AppState(Config.default(), [spec()], authenticator());
    const app = router(state);
    const bogus = { authorization: "Bearer omz_s_bogus" };
    for (const [method, path, init] of [
      ["GET", `${ACCESS}/users/${BAD}/roles`, {}],
      ["GET", `${ACCESS}/users?max=x`, {}],
      ["PUT", `${ACCESS}/groups/${BAD}/roles`, { body: "{" }],
      ["POST", "/api/keys", { body: "{}" }],
    ] as [string, string, RequestInit][]) {
      const response = await app.request(path, { method, headers: bogus, ...init });
      const body = (await response.json()) as { error: { code: string } };
      expect([path, response.status, body.error.code]).toEqual([path, 401, "unauthorized"]);
    }
    // Without a credential the caller is anonymous and the extractors answer first.
    const response = await app.request(`${ACCESS}/users/${BAD}/roles`);
    const body = (await response.json()) as { error: { code: string } };
    expect([response.status, body.error.code]).toEqual([400, "bad_request"]);
  });
});
