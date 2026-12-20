// The security handlers have no inline Rust tests; PostgreSQL and live passkey tests cover their routes.

// Order matters.
// These cases pin axum's order: path, query or body, caller, then permissions.
// Keycloak and the database remain untouched until those checks pass.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Actor, Config, newId, type OmzEnv, onError, Secret, settings } from "../../core/index.ts";
import { fixedAuthenticator, testState } from "../../core/testing.ts";
import { PASSKEY_SETTING } from "./bootstrap.ts";
import { createSession } from "./index.ts";
import { Enabled } from "./kc.ts";
import {
  clearPasskeys,
  deletePasskey,
  getSecurity,
  listPasskeys,
  removePassword,
  renamePasskey,
  resetPassword,
  setPassword,
  userSecurity,
  wrongPassword,
} from "./security.ts";
import { TempDb, app as moduleRoutes, remember, serve, state as stateFor } from "./testing.ts";

const ADA = "0190b5a0-0000-7000-8000-000000000001";

function app(actor: Actor): Hono<OmzEnv> {
  const state = testState([], { authenticator: fixedAuthenticator(actor) });
  const routes = new Hono<OmzEnv>();
  routes.onError(onError);
  routes.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  routes.get("/api/me/security", getSecurity(state));
  routes.get("/api/me/passkeys", listPasskeys(state));
  routes.patch("/api/me/passkeys/:id", renamePasskey(state));
  routes.delete("/api/me/passkeys/:id", deletePasskey(state));
  routes.post("/api/me/password", setPassword(state));
  routes.delete("/api/me/password", removePassword(state));
  routes.get("/api/v1/access/users/:id/security", userSecurity(state));
  routes.post("/api/v1/access/users/:id/password", resetPassword(state));
  routes.delete("/api/v1/access/users/:id/passkeys", clearPasskeys(state));
  return routes;
}

async function answer(response: Response): Promise<[number, string]> {
  const body = (await response.json()) as { error: { code: string } };
  return [response.status, body.error.code];
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

describe("security", () => {
  test("own_methods_need_a_signed_in_person", async () => {
    const anonymous = app(Actor.anonymous());
    for (const [path, init] of [
      ["/api/me/security", {}],
      ["/api/me/passkeys", {}],
      ["/api/me/passkeys/p1", { method: "DELETE" }],
      ["/api/me/password", { method: "DELETE" }],
      ["/api/me/password", json({ new: "x" })],
    ] as [string, RequestInit][]) {
      expect(await answer(await anonymous.request(path, init)), path).toEqual([401, "unauthorized"]);
    }
  });

  test("query_and_body_rejections_come_before_the_caller", async () => {
    const anonymous = app(Actor.anonymous());
    const [status, code] = await answer(await anonymous.request("/api/me/passkeys?limit=x"));
    expect([status, code]).toEqual([400, "bad_request"]);
    const unsupported = await anonymous.request("/api/me/password", { method: "POST", body: "{}" });
    expect(await answer(unsupported)).toEqual([415, "unsupported_media_type"]);
    expect(await answer(await anonymous.request("/api/me/password", json({})))).toEqual([422, "invalid_body"]);
  });

  test("admin_tools_check_the_path_then_the_permission", async () => {
    const member = app(Actor.user({ id: ADA, email: "ada@example.com", roles: ["member"] }));
    expect(await answer(await member.request("/api/v1/access/users/nope/security"))).toEqual([400, "bad_request"]);
    expect(await answer(await member.request(`/api/v1/access/users/${ADA}/security`))).toEqual([
      403,
      "forbidden",
    ]);
    expect(
      await answer(await member.request(`/api/v1/access/users/${ADA}/password`, json({ temporary: "yes" }))),
    ).toEqual([422, "invalid_body"]);
    expect(await answer(await member.request(`/api/v1/access/users/${ADA}/password`, json({})))).toEqual([
      403,
      "forbidden",
    ]);
    expect(
      await answer(await member.request(`/api/v1/access/users/${ADA}/passkeys`, { method: "DELETE" })),
    ).toEqual([403, "forbidden"]);
  });

  test("validation_comes_before_keycloak", async () => {
    const admin = app(Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] }));
    const blank = await admin.request(`/api/v1/access/users/${ADA}/password`, json({ password: " " }));
    expect(blank.status).toBe(400);
    expect(await blank.json()).toMatchObject({
      error: { code: "invalid_password", fields: { password: "A new password is required" } },
    });
    const own = await admin.request("/api/me/password", json({ new: "\t" }));
    expect(await own.json()).toMatchObject({ error: { code: "invalid_password", fields: { new: "A new password is required" } } });
    const label = await admin.request("/api/me/passkeys/p1", { ...json({ label: "  " }), method: "PATCH" });
    expect(await answer(label)).toEqual([400, "invalid_label"]);
    // Without a database, Keycloak cannot be reached: the server is not set up.
    expect(await answer(await admin.request(`/api/v1/access/users/${ADA}/security`))).toEqual([503, "not_ready"]);
  });

  test("a_wrong_current_password_is_forbidden", () => {
    const error = wrongPassword();
    expect(error.status()).toBe(403);
    expect(error.body()).toEqual({
      error: {
        code: "wrong_password",
        message: "the current password is not right",
        hint: "Check your current password. An admin can reset it if you lost it.",
      },
    });
  });
});

// These cases check request and response shapes against the serde-derived security types.
// Valid bodies and queries pass extraction.
// The caller check returns 401 for anonymous users or 403 without permission.
// Invalid input gets axum's rejection with serde's exact text.

/// Every `[body, status, code]` case against `method path`.
async function bodies(
  routes: Hono<OmzEnv>,
  method: string,
  path: string,
  cases: [unknown, number, string][],
): Promise<void> {
  for (const [body, status, code] of cases) {
    const [got, gotCode] = await answer(await routes.request(path, { ...json(body), method }));
    expect([JSON.stringify(body), got, gotCode]).toEqual([JSON.stringify(body), status, code]);
  }
}

describe("security wire", () => {
  test("new_passwords_take_an_absent_or_null_current_password", async () => {
    // NewPassword: `current: Option<String>`, `new: String`.
    await bodies(app(Actor.anonymous()), "POST", "/api/me/password", [
      [{ new: "x" }, 401, "unauthorized"],
      [{ new: "x", current: null }, 401, "unauthorized"],
      [{ new: "x", current: "y", other: 1 }, 401, "unauthorized"],
      [{}, 422, "invalid_body"],
      [{ current: "y" }, 422, "invalid_body"],
      [{ new: null }, 422, "invalid_body"],
      [{ new: "x", current: 5 }, 422, "invalid_body"],
    ]);
  });

  test("password_resets_take_absent_or_null_options", async () => {
    // ResetPassword: `password: Option<String>`, `temporary: Option<bool>`.
    const member = app(Actor.user({ id: ADA, email: "ada@example.com", roles: ["member"] }));
    await bodies(member, "POST", `/api/v1/access/users/${ADA}/password`, [
      [{}, 403, "forbidden"],
      [{ password: null, temporary: null }, 403, "forbidden"],
      [{ password: "p", temporary: false, other: [] }, 403, "forbidden"],
      [{ password: 5 }, 422, "invalid_body"],
      [{ temporary: 1 }, 422, "invalid_body"],
      [null, 422, "invalid_body"],
    ]);
  });

  test("renames_need_a_label", async () => {
    // Rename: `label: String`.
    await bodies(app(Actor.anonymous()), "PATCH", "/api/me/passkeys/p1", [
      [{ label: "Work laptop" }, 401, "unauthorized"],
      [{ label: "Work laptop", id: "p2" }, 401, "unauthorized"],
      [{}, 422, "invalid_body"],
      [{ label: null }, 422, "invalid_body"],
    ]);
  });

  test("page_query_limit_reads_like_usize_from_str", async () => {
    // PageQuery: `limit: Option<usize>`, `cursor: Option<String>` through serde_urlencoded.
    const anonymous = app(Actor.anonymous());
    for (const query of ["limit=0", "limit=%2B3", "limit=18446744073709551615", "cursor=x", "cursor=", "other=1.0"]) {
      expect([query, ...(await answer(await anonymous.request(`/api/me/passkeys?${query}`)))]).toEqual([
        query,
        401,
        "unauthorized",
      ]);
    }
    for (const value of ["1.0", "-1", "+3", "", "18446744073709551616"]) {
      expect([value, ...(await answer(await anonymous.request(`/api/me/passkeys?limit=${value}`)))]).toEqual([
        value,
        400,
        "bad_request",
      ]);
    }
  });

  test("answers_keep_struct_order_and_null_options", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const person = newId();
    const actions: string[] = [];
    const keycloak = new Hono<OmzEnv>();
    keycloak.post("/kc/realms/master/protocol/openid-connect/token", (c) =>
      c.json({ access_token: "t", expires_in: 300 }),
    );
    keycloak.get("/kc/admin/realms/omz/users/:id", (c) =>
      c.json({
        id: c.req.param("id"),
        username: "grace",
        email: "grace@example.com",
        firstName: "Grace",
        lastName: "Hopper",
        enabled: true,
        requiredActions: actions,
      }),
    );
    keycloak.get("/kc/admin/realms/omz/users/:id/credentials", (c) =>
      c.json([{ id: "c1", type: "password", createdDate: 1_700_000_000_000 }]),
    );
    keycloak.get("/kc/admin/realms/omz/users/:id/federated-identity", (c) => c.json([]));
    keycloak.put("/kc/admin/realms/omz/users/:id/reset-password", (c) => {
      actions.splice(0, actions.length, "UPDATE_PASSWORD");
      return c.body(null, 204);
    });
    const config = Config.default();
    config.keycloak = { url: `${serve(keycloak)}/kc`, adminUser: "admin", adminPassword: new Secret("pw") };
    const st = await stateFor(config, db);
    const routes = moduleRoutes(st);
    const boss = newId();
    remember(boss, ["admin"], Enabled.Yes);
    const auth = { authorization: `Bearer ${await createSession(st, boss)}`, "content-type": "application/json" };
    const ask = async (method: string, path: string, body?: unknown): Promise<[number, string]> => {
      const init: RequestInit = { method, headers: auth };
      if (body !== undefined) init.body = JSON.stringify(body);
      const response = await routes.request(path, init);
      return [response.status, await response.text()];
    };

    // Security: `unavailable_reason` is a plain Option (null, never absent).
    expect(await ask("GET", `/api/v1/access/users/${person}/security`)).toEqual([
      200,
      '{"password":true,"password_temporary":false,"passkeys":[],"passkeys_available":false,' +
        '"unavailable_reason":"no_domain","linked":[]}',
    ]);
    // ResetAnswer: `password` is null when the caller chose it.
    expect(
      await ask("POST", `/api/v1/access/users/${person}/password`, { password: "chosen one", temporary: null }),
    ).toEqual([200, '{"password":null,"temporary":true}']);
    const [status, generated] = await ask("POST", `/api/v1/access/users/${person}/password`, { temporary: false });
    expect(status).toBe(200);
    expect(Object.keys(JSON.parse(generated) as object)).toEqual(["password", "temporary"]);
    expect(generated).toMatch(/^\{"password":"[^"]+","temporary":false\}$/);
    await settings.set(st.db().sql, PASSKEY_SETTING, "work.example.com");
    expect(await ask("GET", `/api/v1/access/users/${person}/security`)).toEqual([
      200,
      '{"password":true,"password_temporary":true,"passkeys":[],"passkeys_available":true,' +
        '"unavailable_reason":null,"linked":[]}',
    ]);
    // Cleared: `removed` is a usize.
    expect(await ask("DELETE", `/api/v1/access/users/${person}/passkeys`)).toEqual([200, '{"removed":0}']);
    await st.db().close();
  });
});
