import { describe, expect, test } from "bun:test";

import type { z } from "zod";

import {
  Actor,
  Config,
  deserializeJsonText,
  deserializeQuery,
  Module,
  NIL_UUID,
  newId,
  OmzError,
  settings,
} from "../../core/index.ts";
import { spec as bareSpec, fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { ClaimHandoffSchema, CreateHandoffSchema, RegisterPasskeySchema, ReturnQuerySchema } from "./flows.ts";
import { CallbackQuerySchema, cannotReach, checkScopes, CreateKeySchema, LoginSchema, offset, page } from "./http.ts";
import { createSession, spec } from "./index.ts";
import { Enabled, SECRET_SETTING } from "./kc.ts";
import { rememberRoleGrants } from "./key-roles.ts";
import { createApiKey, type ListedKey } from "./store.ts";
import { app, at, call, remember, state as stateFor, TempDb, type Value } from "./testing.ts";

/** A built-in module `id` shown as `name`, with no routes. */
const named = (id: string, name: string, enabled = true) => new Module({ ...bareSpec(id, enabled), name });

/** The error `run` throws, or `undefined` when it returns. */
function thrown(run: () => void): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("http", () => {
  test("key_scopes_are_known_and_held", () => {
    const catalog = ["people:read", "people:write"];
    const member = Actor.user({ id: NIL_UUID, email: "a@example.com", roles: ["member", "people:read"] });
    expect(thrown(() => checkScopes(member, ["people:read", "member"], catalog))).toBeUndefined();
    const forbidden = thrown(() => checkScopes(member, ["people:write"], catalog));
    expect(forbidden instanceof OmzError && forbidden.kind === "forbidden" && forbidden.permission).toBe(
      "people:write",
    );
    const admin = thrown(() => checkScopes(member, ["admin"], catalog));
    expect(admin instanceof OmzError && admin.kind).toBe("forbidden");
    for (const bad of [[], ["people:read", "nope:read"]]) {
      const error = thrown(() => checkScopes(member, bad, catalog));
      expect(
        error instanceof OmzError &&
          error.kind === "invalid" &&
          error.code === "invalid_scopes" &&
          error.fields !== undefined &&
          "scopes" in error.fields,
        JSON.stringify(bad),
      ).toBe(true);
    }
    const root = Actor.user({ id: NIL_UUID, email: "a@example.com", roles: ["admin"] });
    expect(thrown(() => checkScopes(root, ["admin", "guest", "people:write"], catalog))).toBeUndefined();
  });

  test("cannot_reach_names_later_modules_the_owner_can_use_and_the_key_cannot", () => {
    const modules = [
      named("people", "People"),
      named("drive", "Drive"),
      named("expenses", "Expenses"),
      named("crm", "CRM"),
      named("audit", "Audit", false),
      named("meet", "Meetings"),
    ];
    const owner = ["member", "people:read", "drive:read", "expenses:write", "crm:read", "audit:read"];
    const later = ["audit", "crm", "drive", "expenses", "meet"];
    const key = (scopes: string[], follows = false): ListedKey => ({
      id: NIL_UUID,
      name: "k",
      scopes,
      created_at: "2026-01-01T00:00:00Z",
      last_used_at: null,
      follows_owner: follows,
      later,
    });
    // Not People (there before the key), not Audit (off), not Meetings (the owner holds none of it); sorted by name.
    expect(cannotReach(key(["member", "people:read"]), owner, modules)).toEqual(["CRM", "Drive", "Expenses"]);
    // `member` and `guest` grant nothing by role; a permission of a module reaches it.
    expect(cannotReach(key(["guest", "drive:read"]), owner, modules)).toEqual(["CRM", "Expenses"]);
    expect(cannotReach(key(["member", "people:read"], true), owner, modules)).toEqual([]);
    expect(cannotReach(key(["admin"]), ["admin"], modules)).toEqual([]);
    expect(cannotReach(key(["people:read"]), ["admin"], modules)).toEqual(["CRM", "Drive", "Expenses", "Meetings"]);
    expect(cannotReach({ ...key(["people:read"]), later: [] }, owner, modules)).toEqual([]);
    expect(cannotReach(key(["people:read"]), [], modules)).toEqual([]);
  });
});

// ---- handler parity: statuses, headers and bodies as axum answered them ----

/// One base64url JWT segment of `value`.
function part(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(sub: string): string {
  return `${part({ alg: "none" })}.${part({ sub })}.sig`;
}

interface Account {
  email: string;
  password: string;
  /// The password is right but temporary: Keycloak wants `UPDATE_PASSWORD` first.
  temporary: boolean;
}

interface FakeKeycloak {
  url: string;
  forms: [string, string][][];
  requests: string[];
  stop(): void;
}

/// A Keycloak with `accounts` (id → account) behind the password grant and the admin API.
function fakeKeycloak(accounts: Map<string, Account>): FakeKeycloak {
  const forms: [string, string][][] = [];
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname;
      requests.push(`${request.method} ${path}${url.search}`);
      if (request.method === "POST" && path === "/kc/realms/omz/protocol/openid-connect/token") {
        const form = [...new URLSearchParams(await request.text())];
        forms.push(form);
        const get = (key: string) => form.find(([name]) => name === key)?.[1];
        if (get("grant_type") === "client_credentials") return Response.json({ access_token: "admin", expires_in: 300 });
        const found = [...accounts].find(([, account]) => account.email === get("username"));
        if (found !== undefined && found[1].password === get("password")) {
          if (found[1].temporary) {
            return Response.json({ error: "invalid_grant", error_description: "Account is not fully set up" }, { status: 400 });
          }
          return Response.json({ access_token: jwt(found[0]) });
        }
        return Response.json({ error: "invalid_grant", error_description: "Invalid user credentials" }, { status: 401 });
      }
      if (request.method === "GET" && path === "/kc/admin/realms/omz/users") {
        const email = url.searchParams.get("email");
        const hits = [...accounts].filter(([, account]) => account.email === email);
        return Response.json(hits.map(([id, account]) => ({ id, email: account.email })));
      }
      if (request.method === "PUT" && path.endsWith("/reset-password")) {
        const id = path.split("/").at(-2) ?? "";
        const account = accounts.get(id);
        const body = (await request.json()) as { value: string };
        if (account !== undefined) accounts.set(id, { ...account, password: body.value, temporary: false });
        return new Response(null, { status: 204 });
      }
      const user = /^\/kc\/admin\/realms\/omz\/users\/([^/]+)(\/role-mappings\/realm\/composite)?$/.exec(path);
      const account = user === null ? undefined : accounts.get(user[1] ?? "");
      if (request.method === "GET" && user !== null && account !== undefined) {
        if (user[2] !== undefined) return Response.json([{ name: "member" }]);
        return Response.json({
          id: user[1],
          email: account.email,
          firstName: "Ada",
          lastName: "Lovelace",
          enabled: true,
          attributes: {},
          requiredActions: account.temporary ? ["UPDATE_PASSWORD"] : [],
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, forms, requests, stop: () => server.stop(true) };
}

function configFor(keycloak: FakeKeycloak): Config {
  const config = Config.default();
  config.keycloak = { url: `${keycloak.url}/kc` };
  return config;
}

const SESSION_COOKIE = /^omz_session=(omz_s_[A-Za-z0-9_-]{43}); Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/;
const CLEAR_COOKIE = "omz_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";

async function login(routes: ReturnType<typeof app>, body: unknown): Promise<Response> {
  return await routes.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("http handlers", () => {
  test("password_sign_ins_answer_like_keycloak_and_logout_clears_the_cookie", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const ada = newId();
    const temp = newId();
    const keycloak = fakeKeycloak(
      new Map([
        [ada, { email: "ada@example.com", password: "right", temporary: false }],
        [temp, { email: "tim@example.com", password: "temp", temporary: true }],
      ]),
    );
    try {
      const st = await stateFor(configFor(keycloak), db);
      const routes = app(st);
      // No client secret yet: the server is not ready for sign-ins.
      let response = await login(routes, { email: "ada@example.com", password: "right" });
      expect([response.status, at(await response.json(), "error", "code")]).toEqual([503, "not_ready"]);
      await settings.set(st.db().sql, SECRET_SETTING, "s3cret");

      // A wrong password is Keycloak's own message, after looking for the email as a secondary one.
      response = await login(routes, { email: " ada@example.com\u3000", password: "wrong", new_password: null });
      expect(response.status).toBe(401);
      expect(((await response.json()) as Value).error).toEqual({
        code: "invalid_credentials",
        message: "Invalid user credentials",
        hint: "Check the email and password.",
      });
      expect(keycloak.forms[0]).toEqual([
        ["client_id", "omz-server"],
        ["client_secret", "s3cret"],
        ["grant_type", "password"],
        ["username", "ada@example.com"],
        ["password", "wrong"],
        ["scope", "openid"],
      ]);
      expect(keycloak.requests).toContain(
        "GET /kc/admin/realms/omz/users?q=secondary_emails%3Aada%40example.com&briefRepresentation=false&max=2",
      );

      response = await login(routes, { email: "ada@example.com", password: "right" });
      expect([response.status, response.headers.get("content-type")]).toEqual([200, "application/json"]);
      const answer = (await response.json()) as Value;
      expect(Object.keys(answer)).toEqual(["session", "user"]);
      expect(Object.keys(answer.user)).toEqual(["id", "email", "name", "roles", "permissions", "photo_url"]);
      expect(answer.user.id).toBe(ada);
      expect(SESSION_COOKIE.exec(response.headers.get("set-cookie") ?? "")?.[1]).toBe(answer.session);

      const bearer: [string, string][] = [["authorization", `Bearer ${answer.session}`]];
      let [status, , body] = await call(routes, "GET", "/api/me", bearer);
      expect([status, body]).toEqual([200, answer.user]);
      response = await routes.request("/api/auth/logout", {
        method: "POST",
        headers: { cookie: `omz_session=${answer.session}` },
      });
      expect([response.status, response.headers.get("set-cookie"), response.headers.get("content-type")]).toEqual([
        204,
        CLEAR_COOKIE,
        null,
      ]);
      expect(await response.text()).toBe("");
      const left = await st.db().sql.unsafe("SELECT count(*)::int AS n FROM omz.access_sessions");
      expect(left[0]?.["n"]).toBe(0);
      [status] = await call(routes, "GET", "/api/me", bearer);
      expect(status).toBe(401);
      // Without a session, logout still clears the cookie.
      response = await routes.request("/api/auth/logout", { method: "POST" });
      expect([response.status, response.headers.get("set-cookie")]).toEqual([204, CLEAR_COOKIE]);

      // A temporary password: 403 until a new one comes along, then a permanent password and a session.
      response = await login(routes, { email: "tim@example.com", password: "temp" });
      expect([response.status, ((await response.json()) as Value).error]).toEqual([
        403,
        {
          code: "password_change_required",
          message: "this password is temporary; choose a new one",
          hint: "Send the request again with new_password.",
        },
      ]);
      response = await login(routes, { email: "tim@example.com", password: "temp", new_password: " " });
      expect([response.status, at(await response.json(), "error", "fields")]).toEqual([
        400,
        { new_password: "A new password is required" },
      ]);
      response = await login(routes, { email: "tim@example.com", password: "temp", new_password: "fresh" });
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie") ?? "").toMatch(SESSION_COOKIE);
      const audit = await st.db().sql.unsafe(
        "SELECT action, target, data FROM omz.audit_log WHERE action = 'access.password.change'",
        [],
      );
      const rows: unknown[] = [...audit];
      expect(rows).toEqual([{ action: "access.password.change", target: `user:${temp}`, data: { temporary: true } }]);
      response = await login(routes, { email: "tim@example.com", password: "fresh" });
      expect(response.status).toBe(200);
      await st.db().close();
    } finally {
      keycloak.stop();
    }
  });

  test("a key without scopes skips roles of modules the server does not run; named ones are still refused", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const st = await stateFor(Config.default(), db);
    const routes = app(st);
    const owner = newId();
    // A role a removed module left in Keycloak.
    remember(owner, ["member", "people:read", "gone:admin"], Enabled.Yes);
    const mine: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
    let [status, , body] = await call(routes, "POST", "/api/keys", mine, { name: "cli" });
    expect([status, at(body, "scopes")]).toEqual([201, ["member", "people:read"]]);
    [status, , body] = await call(routes, "POST", "/api/keys", mine, { name: "x", scopes: ["gone:admin"] });
    expect([status, at(body, "error", "code"), at(body, "error", "fields")]).toEqual([
      400,
      "invalid_scopes",
      { scopes: "gone:admin is not a scope" },
    ]);
    await st.db().close();
  });

  test("a key scoped to the member role holds the permissions that role grants, while its owner holds them", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const st = await stateFor(Config.default(), db);
    const routes = app(st);
    const owner = newId();
    remember(owner, ["member", "people:read"], Enabled.Yes);
    // The member role grants people:read and access:read; the owner holds only the first.
    rememberRoleGrants("member", ["people:read", "access:read"]);
    const mine: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
    let [status, , body] = await call(routes, "POST", "/api/keys", mine, { name: "member key", scopes: ["member"] });
    expect([status, at(body, "scopes")]).toEqual([201, ["member"]]);
    const key: [string, string][] = [["authorization", `Bearer ${at(body, "token") as string}`]];
    [status, , body] = await call(routes, "GET", "/api/me", key);
    expect([status, at(body, "roles"), at(body, "permissions")]).toEqual([200, ["member", "people:read"], ["people:read"]]);

    // People came, or changed, after the key was made: the role adds none of its permissions.
    const sql = st.db().sql;
    await sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 hour'");
    await sql.unsafe("UPDATE omz.modules SET updated_at = now() WHERE id = 'people'");
    [status, , body] = await call(routes, "GET", "/api/me", key);
    expect([status, at(body, "roles"), at(body, "permissions")]).toEqual([200, ["member"], []]);

    await sql.unsafe("UPDATE omz.modules SET updated_at = now() - interval '1 day' WHERE id = 'people'");
    [status, , body] = await call(routes, "GET", "/api/me", key);
    expect([status, at(body, "roles"), at(body, "permissions")]).toEqual([200, ["member", "people:read"], ["people:read"]]);
    // The key is stored with the mark; the answer shows the scopes as given.
    const [, , listed] = await call(routes, "GET", "/api/keys", mine);
    expect(at(listed, "items", 0, "scopes")).toEqual(["member"]);
    // A key made on v0.2.5 has no mark: it keeps the role's name only, which opens nothing, as there.
    const old = await createApiKey(st, owner, "v0.2.5 member key", ["member"]);
    [status, , body] = await call(routes, "GET", "/api/me", [["authorization", `Bearer ${old.token}`]]);
    expect([status, at(body, "roles"), at(body, "permissions")]).toEqual([200, ["member"], []]);
    await st.db().close();
  });

  test("a key made on v0.2.5 without scopes keeps the set v0.2.5 gave it, less what its owner lost, and follows nothing new", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const st = await stateFor(Config.default(), db);
    const routes = app(st);
    const sql = st.db().sql;
    const owner = newId();
    // v0.2.5 stored the owner's roles of the day as a scope-less key's scopes.
    const old = await createApiKey(st, owner, "laptop", ["member", "people:read"]);
    await sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 day'");
    // Since the update the member role grants more, and the owner holds it.
    rememberRoleGrants("member", ["people:read", "access:read"]);
    remember(owner, ["member", "people:read", "access:read"], Enabled.Yes);
    const key: [string, string][] = [["authorization", `Bearer ${old.token}`]];
    let [status, , body] = await call(routes, "GET", "/api/me", key);
    expect([status, at(body, "roles"), at(body, "permissions")]).toEqual([200, ["member", "people:read"], ["people:read"]]);
    // The owner gets a module's permission after the update: the key does not follow.
    remember(owner, ["member", "people:read", "access:read", "crm:read"], Enabled.Yes);
    const actor = await st.authenticator()(st, new Headers(key));
    expect([actor.can("people:read"), actor.can("crm:read"), actor.can("access:read")]).toEqual([true, false, false]);
    // The owner loses people:read: so does the key.
    remember(owner, ["member", "access:read"], Enabled.Yes);
    [status, , body] = await call(routes, "GET", "/api/me", key);
    expect([status, at(body, "roles"), at(body, "permissions")]).toEqual([200, ["member"], []]);
    await st.db().close();
  });

  test("a key made on v0.2.5 with the admin scope reaches every module, later ones too, while its owner is an admin", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const st = await stateFor(Config.default(), db);
    const owner = newId();
    remember(owner, ["admin"], Enabled.Yes);
    const old = await createApiKey(st, owner, "root", ["admin"]);
    // Every module came after the key.
    await st.db().sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 day'");
    await st.db().sql.unsafe("UPDATE omz.modules SET updated_at = now()");
    const headers = new Headers([["authorization", `Bearer ${old.token}`]]);
    const actor = await st.authenticator()(st, headers);
    expect([actor.can("crm:read"), actor.can("drive:write"), actor.can("x.vendors:admin")]).toEqual([true, true, true]);
    remember(owner, ["member"], Enabled.Yes);
    expect((await st.authenticator()(st, headers)).can("crm:read")).toBe(false);
    await st.db().close();
  });

  test("api_keys_answer_201_and_204_and_hide_other_people_s_keys", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const st = await stateFor(Config.default(), db);
    const routes = app(st);
    const owner = newId();
    const other = newId();
    remember(owner, ["member", "people:read"], Enabled.Yes);
    remember(other, ["member"], Enabled.Yes);
    const mine: [string, string][] = [["authorization", `Bearer ${await createSession(st, owner)}`]];
    const theirs: [string, string][] = [["authorization", `Bearer ${await createSession(st, other)}`]];

    let response = await routes.request("/api/keys", {
      method: "POST",
      headers: [...mine, ["content-type", "application/json"]],
      body: '{"name": " ci ", "scopes": null}',
    });
    expect([response.status, response.headers.get("content-type")]).toEqual([201, "application/json"]);
    const created = (await response.json()) as Value;
    expect(Object.keys(created)).toEqual(["id", "token", "name", "scopes"]);
    expect([created.name, created.scopes, (created.token as string).startsWith("omz_k_")]).toEqual([
      "ci",
      ["member", "people:read"],
      true,
    ]);
    let [status, , body] = await call(routes, "POST", "/api/keys", mine, { name: "x".repeat(101) });
    expect([status, at(body, "error", "fields")]).toEqual([400, { name: "Use 1 to 100 characters" }]);
    [status, , body] = await call(routes, "POST", "/api/keys", mine, { name: "x", scopes: ["people:write"] });
    expect([status, at(body, "error", "code")]).toEqual([403, "forbidden"]);

    response = await routes.request("/api/keys", { headers: mine });
    const list = (await response.json()) as Value;
    expect([response.status, Object.keys(list), list.next_cursor]).toEqual([200, ["items", "next_cursor"], null]);
    expect(Object.keys(list.items[0])).toEqual([
      "id",
      "name",
      "scopes",
      "created_at",
      "last_used_at",
      "follows_owner",
      "cannot_reach",
      "current",
    ]);
    const [first] = list.items;
    expect([first.id, first.last_used_at, first.follows_owner, first.cannot_reach, first.current]).toEqual([
      created.id,
      null,
      true,
      [],
      false,
    ]);
    [status] = await call(routes, "GET", "/api/keys", []);
    expect(status).toBe(401);

    // Path is extracted first; then someone else's key, even for nobody signed in, is a 404.
    [status, , body] = await call(routes, "DELETE", "/api/keys/nope", []);
    expect([status, at(body, "error", "code")]).toEqual([400, "bad_request"]);
    for (const auth of [theirs, []]) {
      [status, , body] = await call(routes, "DELETE", `/api/keys/${created.id}`, auth);
      expect([status, at(body, "error", "code")]).toEqual([404, "not_found"]);
    }
    response = await routes.request(`/api/keys/${created.id}`, { method: "DELETE", headers: mine });
    expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([204, null, ""]);
    [status] = await call(routes, "DELETE", `/api/keys/${created.id}`, mine);
    expect(status).toBe(404);
    await st.db().close();
    await db.drop();
  });

  test("lists_page_by_offset_cursors", () => {
    const items = [1, 2, 3, 4, 5];
    expect(page(items, {})).toEqual({ items, next_cursor: null });
    expect(page(items, { limit: 2 })).toEqual({ items: [1, 2], next_cursor: "2" });
    expect(page(items, { limit: 2, cursor: "4" })).toEqual({ items: [5], next_cursor: null });
    expect(page(items, { limit: 0, cursor: "+1" })).toEqual({ items: [2], next_cursor: "2" });
    expect(page(items, { cursor: "18446744073709551615" })).toEqual({ items: [], next_cursor: null });
    expect([offset("0"), offset("+7"), offset("007"), offset("18446744073709551615")]).toEqual([
      0n,
      7n,
      7n,
      18446744073709551615n,
    ]);
    for (const cursor of ["", "+", "-1", " 1", "1 ", "1.0", "1e3", "0x10", "١", "18446744073709551616"]) {
      const error = thrown(() => offset(cursor));
      expect([cursor, error instanceof OmzError && [error.kind, error.status(), error.code]]).toEqual([
        cursor,
        ["bad_request", 400, "invalid_cursor"],
      ]);
    }
  });

  test("providers_answer_without_a_database", async () => {
    const st = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const response = await moduleApp(st).request("/api/auth/providers");
    expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([
      200,
      "application/json",
      '{"password":true,"google":false,"passkey":false}',
    ]);
  });
});

describe("request schemas", () => {
  test("options_take_missing_or_null_and_the_rest_is_required", async () => {
    // Option<T>: missing and null are both None, through core's serde layer as axum's extractors read them.
    const bodies: [z.ZodType, string, unknown][] = [
      [LoginSchema, '{"email":"a","password":"b"}', { email: "a", password: "b", new_password: undefined }],
      [LoginSchema, '{"email":"a","password":"b","new_password":null}', { email: "a", password: "b", new_password: undefined }],
      [CreateKeySchema, '{"name":"x"}', { name: "x", scopes: undefined }],
      [CreateKeySchema, '{"name":"x","scopes":null}', { name: "x", scopes: undefined }],
      [RegisterPasskeySchema, "{}", { return: undefined }],
      [RegisterPasskeySchema, '{"return":null,"other":1}', { return: undefined }],
      [ClaimHandoffSchema, '{"poll_token":"t","x":1}', { poll_token: "t" }],
      [CreateHandoffSchema, '{"method":{"google":null}}', { method: "google" }],
    ];
    for (const [schema, text, want] of bodies) {
      expect([text, deserializeJsonText(text, schema)]).toEqual([text, want]);
    }
    const queries: [z.ZodType, string, unknown][] = [
      [ReturnQuerySchema, "", { return: undefined }],
      [CallbackQuerySchema, "code=c&x=1", { code: "c", state: undefined, error: undefined, kc_action_status: undefined }],
    ];
    for (const [schema, text, want] of queries) {
      expect([text, deserializeQuery(text, schema)]).toEqual([text, want]);
    }
    // Everything else is required, with serde's `missing field`.
    const st = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const routes = moduleApp(st);
    const missing: [string, string, string][] = [
      ["/api/auth/login", '{"password": "b"}', "email"],
      ["/api/auth/login", '{"email": "a"}', "password"],
      ["/api/keys", '{"scopes": null}', "name"],
      [`/api/auth/handoff/${NIL_UUID}/claim`, "{}", "poll_token"],
      ["/api/auth/handoff", '{"x": null}', "method"],
    ];
    for (const [uri, body, field] of missing) {
      const response = await routes.request(uri, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const answer = (await response.json()) as Value;
      expect([response.status, at(answer, "error", "code")], `${uri} without ${field}`).toEqual([422, "invalid_body"]);
    }
  });
});
