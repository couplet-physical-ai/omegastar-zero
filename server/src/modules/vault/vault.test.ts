//! Non-proxy cases: the admin client against a fake Vaultwarden, the helper endpoints and the OpenAPI document.
//! Proxy cases live in proxy.test.ts.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  type AppState,
  Config,
  NIL_UUID,
  newId,
  OmzError,
  type OmzEnv,
  onError,
  type PersonRef,
  Secret,
  VERSION,
} from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { forgetSessions } from "./admin.ts";
import * as vault from "./index.ts";

const TOKEN = "admin-token";

type Value = Record<string, any>;

interface Vault {
  users: Value[];
  calls: string[];
  session: number;
}

function user(id: string, email: string, status: number, orgs: [string, string][]): Value {
  const organizations = orgs.map(([orgId, name]) => ({ id: orgId, name, type: 2 }));
  // As Vaultwarden 1.37 lists users: `_status` is 0 or 1, and a disabled account has `userEnabled` false.
  const registered = status === 2 ? 0 : status;
  return { id, email, name: id, _status: registered, userEnabled: status !== 2, organizations };
}

function signedIn(mock: Vault, headers: Headers): boolean {
  const cookie = headers.get("cookie") ?? "";
  return mock.session > 0 && cookie === `VW_ADMIN=s${mock.session}`;
}

const status = (code: number, body?: string) => new Response(body ?? null, { status: code });

async function vaultwarden(users: Value[]): Promise<[string, Vault]> {
  const mock: Vault = { users, calls: [], session: 0 };
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: {
      "/vault/admin": {
        POST: async (request) => {
          if (request.headers.get("content-type") !== "application/x-www-form-urlencoded") {
            return status(415, "Form requests must have `Content-Type: application/x-www-form-urlencoded`");
          }
          const form = new URLSearchParams(await request.text());
          mock.calls.push("login");
          if (form.get("token") !== TOKEN) return status(401, "Invalid admin token");
          mock.session += 1;
          return new Response("<html>", {
            status: 200,
            headers: { "set-cookie": `VW_ADMIN=s${mock.session}; HttpOnly; Path=/vault/admin` },
          });
        },
      },
      "/vault/admin/users": {
        GET: (request) => {
          if (!signedIn(mock, request.headers)) return status(401);
          return Response.json(mock.users.filter((u) => u["hidden"] === undefined));
        },
      },
      "/vault/admin/invite": {
        POST: async (request) => {
          if (!signedIn(mock, request.headers)) return status(401);
          const body = (await request.json()) as Value;
          const email = body["email"] as string;
          if (mock.users.some((u) => u["email"] === email)) {
            return Response.json({ message: "User already exists" }, { status: 400 });
          }
          mock.calls.push(`invite ${email}`);
          const id = `u${mock.users.length}`;
          mock.users.push(user(id, email, 1, []));
          return Response.json({ id });
        },
      },
      "/vault/admin/users/org_type": {
        POST: async (request) => {
          if (!signedIn(mock, request.headers)) return status(401);
          const text = await request.text();
          const body = JSON.parse(text) as Value;
          mock.calls.push(`org_type ${body["user_uuid"]} ${body["org_uuid"]} ${body["user_type"]}`);
          // `json!` is a `BTreeMap`: the keys go out sorted, byte for byte.
          mock.calls.push(`org_type body ${text}`);
          const role = Number.parseInt(body["user_type"] as string, 10);
          for (const u of mock.users) {
            if (u["id"] !== body["user_uuid"]) continue;
            for (const org of u["organizations"] as Value[]) {
              if (org["id"] === body["org_uuid"]) org["type"] = role;
            }
          }
          return status(200);
        },
      },
      "/vault/admin/users/:id/:action": {
        POST: (request) => {
          if (!signedIn(mock, request.headers)) return status(401);
          // Vaultwarden's admin routes carry `format = "application/json"`: Rocket matches them only
          // for a JSON body, and anything else falls through to 404.
          const json = (request.headers.get("content-type") ?? "").startsWith("application/json");
          if (!json) return status(404);
          const { id, action } = request.params;
          mock.calls.push(`${action} ${id}`);
          if (action === "delete") {
            mock.users = mock.users.filter((u) => u["id"] !== id);
            return status(200);
          }
          for (const u of mock.users) {
            if (u["id"] === id) u["userEnabled"] = action === "enable";
          }
          return status(200);
        },
      },
    },
    fetch: () => status(404),
  });
  return [`http://127.0.0.1:${fake.port}/vault`, mock];
}

function state(url: string | undefined, token: string): AppState {
  const config = Config.default();
  config.vault = { adminPassword: new Secret(token) };
  if (url !== undefined) config.vault.url = url;
  return testState([vault.spec()], { config });
}

function person(email: string): PersonRef {
  return { id: newId(), email, name: "Someone" };
}

function domainCode(error: unknown): string {
  if (!(error instanceof OmzError) || error.kind !== "domain") throw new Error(`unexpected error ${String(error)}`);
  return error.code ?? "";
}

async function failure(run: Promise<unknown>): Promise<unknown> {
  try {
    await run;
  } catch (error) {
    return error;
  }
  throw new Error("expected an error");
}

/// Puts the actor the `x-test-actor` header names in the request: `user:<email> <roles…>` or `key <scopes…>`.
function withActor(routes: Hono<OmzEnv>): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    const spec = c.req.header("x-test-actor");
    let actor: Actor;
    if (spec === undefined) {
      actor = Actor.anonymous();
    } else {
      const [kind = "", ...roles] = spec.split(" ");
      actor = kind.startsWith("user:")
        ? Actor.user({ id: NIL_UUID, email: kind.slice("user:".length), roles })
        : Actor.apiKey({ key_id: NIL_UUID, owner: NIL_UUID, scopes: roles });
    }
    c.set("actor", actor);
    await next();
  });
  app.route("/", routes);
  return app;
}

async function server(users: Value[]): Promise<[Hono<OmzEnv>, Vault]> {
  const [url, mock] = await vaultwarden(users);
  return [withActor(vault.spec().routes(state(url, TOKEN))), mock];
}

async function call(app: Hono<OmzEnv>, method: string, path: string, actor?: string): Promise<[number, any]> {
  const headers: Record<string, string> = {};
  if (actor !== undefined) headers["x-test-actor"] = actor;
  const response = await app.request(path, { method, headers });
  const text = await response.text();
  try {
    return [response.status, JSON.parse(text)];
  } catch {
    return [response.status, null];
  }
}

const get = (app: Hono<OmzEnv>, path: string, actor?: string) => call(app, "GET", path, actor);

describe("tests", () => {
  test("provision_invites_new_people_and_reenables_disabled_ones", async () => {
    const [url, mock] = await vaultwarden([user("a", "ada@example.com", 0, []), user("d", "dora@example.com", 2, [])]);
    const s = state(url, TOKEN);
    await vault.provision(s, person(" New@Example.com "));
    await vault.provision(s, person("ADA@example.com"));
    await vault.provision(s, person("dora@example.com"));
    expect(mock.calls, "one sign-in serves every call").toEqual(["login", "invite new@example.com", "enable d"]);
  });

  test("deactivate_disables_only_live_accounts", async () => {
    const [url, mock] = await vaultwarden([
      user("a", "ada@example.com", 0, []),
      user("i", "ivy@example.com", 1, []),
      user("d", "dora@example.com", 2, []),
    ]);
    const s = state(url, TOKEN);
    for (const email of ["ada@example.com", "ivy@example.com", "dora@example.com", "nobody@example.com"]) {
      await vault.deactivate(s, person(email));
    }
    expect(mock.calls).toEqual(["login", "disable a", "disable i"]);
  });

  test("deactivate_and_delete_send_the_json_vaultwarden_routes_need", async () => {
    const [url, mock] = await vaultwarden([user("a", "ada@example.com", 0, []), user("b", "bo@example.com", 0, [])]);
    const s = state(url, TOKEN);
    await vault.deactivate(s, person("ada@example.com"));
    await vault.delete(s, person("bo@example.com"));
    await vault.delete(s, person("nobody@example.com"));
    expect(mock.calls).toEqual(["login", "disable a", "delete b"]);
    const ada = mock.users.find((u) => u["id"] === "a");
    expect(ada?.["userEnabled"], "ada's account is disabled").toBe(false);
    expect(
      mock.users.every((u) => u["id"] !== "b"),
      "bo's account is gone",
    ).toBe(true);
  });

  test("bootstrap_checks_the_admin_token", async () => {
    const [url, mock] = await vaultwarden([user("a", "ada@example.com", 0, [])]);
    await vault.bootstrap(state(url, TOKEN));
    let error = await failure(vault.bootstrap(state(url, "wrong")));
    expect(domainCode(error)).toBe("vault_error");
    expect((error as OmzError).status()).toBe(502);
    expect(String((error as OmzError).message)).toContain("401");
    expect(mock.calls).toEqual(["login", "login"]);
    error = await failure(vault.bootstrap(state(undefined, TOKEN)));
    expect(domainCode(error)).toBe("vault_not_configured");
    expect((error as OmzError).status()).toBe(503);
  });

  test("an_expired_admin_session_signs_in_again", async () => {
    const [url, mock] = await vaultwarden([user("a", "ada@example.com", 0, [])]);
    const s = state(url, TOKEN);
    await vault.deactivate(s, person("x@example.com"));
    mock.session += 1;
    await vault.deactivate(s, person("x@example.com"));
    await vault.deactivate(s, person("x@example.com"));
    expect(mock.calls).toEqual(["login", "login"]);
  });

  test("vaultwarden_errors_carry_its_message", async () => {
    const ghost = user("g", "ghost@example.com", 0, []);
    ghost["hidden"] = true;
    const [url] = await vaultwarden([ghost]);
    const error = await failure(vault.provision(state(url, TOKEN), person("ghost@example.com")));
    expect(domainCode(error)).toBe("vault_error");
    expect((error as OmzError).message).toBe("Vaultwarden answered 400 Bad Request: User already exists");
  });

  test("status_shows_the_callers_account_and_the_shared_org", async () => {
    const [app] = await server([
      user("a", "ada@example.com", 0, [
        ["org-1", "Shared"],
        ["org-2", "Other"],
      ]),
      user("b", "bo@example.com", 0, [["org-2", "Other"]]),
      user("i", "ivy@example.com", 1, []),
    ]);
    const path = "/api/v1/passwords/status";
    const [code, ada] = await get(app, path, "user:Ada@example.com passwords:read");
    expect(code).toBe(200);
    expect(ada).toEqual({
      email: "Ada@example.com",
      account: "registered",
      shared_org_id: "org-1",
      in_shared: true,
      can_admin: false,
      shared_admin: false,
    });
    const [, bo] = await get(app, path, "user:bo@example.com passwords:read passwords:admin");
    expect([bo["in_shared"], bo["can_admin"]]).toEqual([false, true]);
    const [, ivy] = await get(app, path, "user:ivy@example.com passwords:read");
    expect(ivy["account"]).toBe("invited");
    const [, fresh] = await get(app, path, "user:new@example.com passwords:read");
    expect([fresh["account"], fresh["shared_org_id"]]).toEqual(["none", "org-1"]);
  });

  test("status_needs_a_signed_in_person_with_read_access", async () => {
    const [app] = await server([]);
    const path = "/api/v1/passwords/status";
    expect((await get(app, path))[0]).toBe(401);
    expect((await get(app, path, "user:a@example.com people:read"))[0]).toBe(403);
    const [code, body] = await get(app, path, "key passwords:read");
    expect(code).toBe(400);
    expect(body["error"]["code"]).toBe("user_session_required");
  });

  test("enroll_invites_the_caller_only", async () => {
    const [app, mock] = await server([]);
    const url = "/api/v1/passwords/enroll";
    let [code, body] = await call(app, "POST", url, "user:new@example.com passwords:read");
    expect(code).toBe(403);
    [code, body] = await call(app, "POST", url, "user:New@example.com passwords:write");
    expect(code).toBe(200);
    expect(body["account"]).toBe("invited");
    expect(mock.calls).toEqual(["login", "invite new@example.com"]);
  });

  test("passwords_admins_in_shared_become_its_admins", async () => {
    const [app, mock] = await server([
      user("a", "ada@example.com", 0, [["org-1", "Shared"]]),
      user("i", "ivy@example.com", 0, []),
    ]);
    const url = "/api/v1/passwords/shared-admin";
    let [code, body] = await call(app, "POST", url, "user:ada@example.com passwords:write");
    expect(code).toBe(403);
    [code, body] = await call(app, "POST", url, "user:ivy@example.com passwords:admin");
    expect(code).toBe(409);
    expect(body["error"]["code"]).toBe("not_in_shared");
    const ada = "user:Ada@example.com passwords:read passwords:admin";
    const [, before] = await get(app, "/api/v1/passwords/status", ada);
    expect(before["shared_admin"]).toBe(false);
    [code, body] = await call(app, "POST", url, ada);
    expect(code).toBe(200);
    expect(body["shared_admin"]).toBe(true);
    expect(body["in_shared"]).toBe(true);
    const [again, repeated] = await call(app, "POST", url, ada);
    expect([again, repeated["shared_admin"]]).toEqual([200, true]);
    const promotions = mock.calls.filter((c) => c.startsWith("org_type"));
    expect(promotions).toEqual([
      "org_type a org-1 1",
      'org_type body {"org_uuid":"org-1","user_type":"1","user_uuid":"a"}',
    ]);
  });

  test("members_lists_vault_accounts_for_admins", async () => {
    const [app] = await server([
      user("z", "zed@example.com", 0, []),
      user("a", "ada@example.com", 0, [["org-1", "Shared"]]),
      user("i", "ivy@example.com", 1, []),
    ]);
    const path = "/api/v1/passwords/members";
    expect((await get(app, path, "user:zed@example.com passwords:write"))[0]).toBe(403);
    const [code, body] = await get(app, path, "key passwords:admin");
    expect(code).toBe(200);
    expect(body).toEqual({
      shared_org_id: "org-1",
      next_cursor: null,
      items: [
        { id: "a", email: "ada@example.com", name: "a", account: "registered", in_shared: true, shared_admin: false },
        { id: "i", email: "ivy@example.com", name: "i", account: "invited", in_shared: false, shared_admin: false },
        { id: "z", email: "zed@example.com", name: "z", account: "registered", in_shared: false, shared_admin: false },
      ],
    });
  });

  test("openapi_names_every_operation", () => {
    const doc = vault.spec().openapi();
    const ids: string[] = [];
    for (const item of Object.values(doc.paths ?? {})) {
      for (const op of [item.get, item.post, item.delete]) {
        const id = (op as { operationId?: string } | undefined)?.operationId;
        if (id !== undefined) ids.push(id);
      }
    }
    ids.sort();
    expect(ids).toEqual([
      "passwords.enroll",
      "passwords.members",
      "passwords.shared_admin",
      "passwords.shared_admin_remove",
      "passwords.shared_remove",
      "passwords.status",
      "passwords.unenroll",
    ]);
  });

  test("openapi_matches_the_golden_document", async () => {
    const golden: unknown = await Bun.file(
      new URL("../../../../tests/parity/golden/openapi-passwords.json", import.meta.url),
    ).json();
    const doc = vault.spec().openapi();
    expect(doc.info.version).toBe(VERSION);
    const normalized = { ...doc, info: { ...doc.info, version: "<version>" } };
    expect(normalized).toEqual(golden as typeof normalized);
  });
});

/// A Vaultwarden whose admin sign-in works and whose user list is `listed`, byte for byte.
function listing(listed: Uint8Array): { url: string; stop(): void } {
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    routes: {
      "/vault/admin": {
        POST: () => new Response("<html>", { headers: { "set-cookie": "VW_ADMIN=s1; Path=/vault/admin" } }),
      },
      "/vault/admin/users": { GET: () => new Response(listed, { headers: { "content-type": "application/json" } }) },
    },
    fetch: () => status(404),
  });
  return { url: `http://127.0.0.1:${fake.port}/vault`, stop: () => void fake.stop(true) };
}

function utf8Bytes(body: string): Uint8Array {
  return new TextEncoder().encode(body);
}

/// Vaultwarden's user list with one account whose `_status` and `Shared` role are the given JSON texts.
function listedUsers(statusText: string, role: string): string {
  return `[{"id":"a","email":"ada@example.com","_status":${statusText},"organizations":[{"id":"o","name":"Shared","type":${role}}]}]`;
}

describe("admin sessions", () => {
  test("requests_that_need_a_session_together_share_one_sign_in", async () => {
    const [url, mock] = await vaultwarden([user("a", "ada@example.com", 0, [])]);
    const s = state(url, TOKEN);
    const deactivate = () => vault.deactivate(s, person("x@example.com"));
    await Promise.all([deactivate(), deactivate(), deactivate(), deactivate(), deactivate()]);
    expect(mock.calls).toEqual(["login"]);
    // Vaultwarden ends the session: the requests that find it ended share one new sign-in.
    mock.session += 1;
    await Promise.all([deactivate(), deactivate(), deactivate(), deactivate(), deactivate()]);
    expect(mock.calls).toEqual(["login", "login"]);
  });

  test("a_restarted_server_reuses_the_stored_admin_session", async () => {
    const db = await TempDb.create();
    if (db === null) return;
    try {
      await restarts(db);
    } finally {
      await db.drop();
    }
  });
});

async function restarts(db: TempDb): Promise<void> {
  const [url, mock] = await vaultwarden([user("a", "ada@example.com", 0, [])]);
  const start = async (token: string) => {
    forgetSessions();
    const s = state(url, token);
    await s.attachDb(await db.connect());
    try {
      await vault.bootstrap(s);
    } finally {
      await s.db().close();
    }
  };
  // Four starts within minutes sign in once: Vaultwarden allows 3 admin sign-ins per 5 minutes.
  for (let i = 0; i < 4; i += 1) await start(TOKEN);
  expect(mock.calls).toEqual(["login"]);
  // An ended session: the next start signs in again and stores the new session.
  mock.session += 1;
  await start(TOKEN);
  await start(TOKEN);
  expect(mock.calls).toEqual(["login", "login"]);
  // A session opened with another admin token is not reused, so a wrong token still fails at start.
  const error = await failure(start("wrong"));
  expect([domainCode(error), (error as OmzError).status()]).toEqual(["vault_error", 502]);
  expect(mock.calls).toEqual(["login", "login", "login"]);
}

describe("port", () => {
  test("vaultwardens_user_list_is_read_as_serde_json_reads_it", async () => {
    const cases: [Uint8Array, number][] = [
      [utf8Bytes(listedUsers("0", "0")), 200],
      // serde's i32 and i64 take no floats, not even whole ones.
      [utf8Bytes(listedUsers("1.0", "0")), 502],
      [utf8Bytes(listedUsers("0", "1.0")), 502],
      [utf8Bytes(listedUsers("1e0", "0")), 502],
      // `serde_json::from_slice` takes no byte order mark and no invalid UTF-8.
      [new Uint8Array([0xef, 0xbb, 0xbf, ...utf8Bytes(listedUsers("0", "0"))]), 502],
      [new Uint8Array([...utf8Bytes('[{"id":"a","email":"'), 0xff, ...utf8Bytes('","_status":0}]')]), 502],
    ];
    for (const [listed, expected] of cases) {
      const fake = listing(listed);
      const app = withActor(vault.spec().routes(state(fake.url, TOKEN)));
      const [code, body] = await get(app, "/api/v1/passwords/members", "key passwords:admin");
      fake.stop();
      const shown = new TextDecoder().decode(listed);
      expect([shown, code]).toEqual([shown, expected]);
      if (expected === 502) expect(body["error"]["code"]).toBe("upstream_error");
      else expect(body["items"][0]["shared_admin"]).toBe(true);
    }
  });

  test("errors_come_in_the_order_axum_finds_them", async () => {
    // With Vault unconfigured, axum checks the path before the handler.
    // The handler checks permission before calling `VaultAdmin::new`.
    const app = withActor(vault.spec().routes(state(undefined, TOKEN)));
    const reader = "user:a@example.com passwords:read";
    const admin = "user:a@example.com passwords:admin";
    for (const suffix of ["", "/shared", "/shared-admin"]) {
      const bad = `/api/v1/passwords/members/%FF${suffix}`;
      const fine = `/api/v1/passwords/members/x${suffix}`;
      for (const actor of [undefined, reader, admin]) {
        const [code, body] = await call(app, "DELETE", bad, actor);
        expect([bad, actor, code]).toEqual([bad, actor, 400]);
        // axum's `Path` rejection, as the JSON rejections layer writes it under `/api/`.
        expect(body).toEqual({
          error: {
            code: "bad_request",
            message: "Invalid URL: Invalid UTF-8 in `id`",
            hint: "Check the request against the API reference.",
          },
        });
      }
      expect((await call(app, "DELETE", fine))[0]).toBe(401);
      expect((await call(app, "DELETE", fine, reader))[0]).toBe(403);
      const [code, body] = await call(app, "DELETE", fine, admin);
      expect([code, body["error"]["code"]]).toEqual([503, "vault_not_configured"]);
    }
    // `user_email`: the permission, then a person's session, then the configuration.
    for (const [method, path, permission] of [
      ["GET", "/api/v1/passwords/status", "passwords:read"],
      ["POST", "/api/v1/passwords/enroll", "passwords:write"],
      ["POST", "/api/v1/passwords/shared-admin", "passwords:admin"],
    ] as const) {
      expect((await call(app, method, path, "key people:read"))[0]).toBe(403);
      const [keyCode, keyBody] = await call(app, method, path, `key ${permission}`);
      expect([keyCode, keyBody["error"]["code"]]).toEqual([400, "user_session_required"]);
      const [code, body] = await call(app, method, path, `user:a@example.com ${permission}`);
      expect([code, body["error"]["code"]]).toEqual([503, "vault_not_configured"]);
    }
    expect((await call(app, "GET", "/api/v1/passwords/members", reader))[0]).toBe(403);
    expect((await call(app, "GET", "/api/v1/passwords/members", "key passwords:admin"))[0]).toBe(503);
  });
});
