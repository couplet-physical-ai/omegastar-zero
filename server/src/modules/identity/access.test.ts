import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { Actor, Config, newId, OmzError, type OmzEnv, onError, Secret } from "../../core/index.ts";
import { fixedAuthenticator, testState } from "../../core/testing.ts";
import {
  type RoleKind,
  checkRole,
  createGroup,
  createRole,
  differences,
  directRoles,
  implied,
  listPermissions,
  listUsers,
  roleChanges,
  roleKind,
  setGroupRoles,
  setUserRoles,
  updateRole,
} from "./access.ts";
import { catalogOf } from "./auth.ts";
import { createSession } from "./index.ts";
import { Enabled } from "./kc.ts";
import { announce, withdraw } from "./modules.ts";
import { TempDb, app as moduleRoutes, remember, serve, state as stateFor, withoutAnnouncedModules } from "./testing.ts";

withoutAnnouncedModules();

/// The error `run` throws, or a failure when it returns.
function thrown(run: () => unknown): OmzError {
  try {
    run();
  } catch (error) {
    if (error instanceof OmzError) return error;
    throw error;
  }
  throw new Error("expected an error");
}

describe("access", () => {
  test("roles_are_builtin_permission_custom_or_hidden", () => {
    const catalog = catalogOf(["people"]);
    const cases: [string, RoleKind | undefined][] = [
      ["admin", "builtin"],
      ["guest", "builtin"],
      ["people:write", "permission"],
      ["auditor", "custom"],
      ["chat:read", "custom"],
      ["default-roles-omz", undefined],
      ["offline_access", undefined],
      ["uma_authorization", undefined],
    ];
    for (const [name, kind] of cases) {
      expect(roleKind(name, catalog), name).toBe(kind);
    }
  });

  test("higher_levels_imply_lower_ones", () => {
    const catalog = catalogOf(["people", "chat", "docs"]);
    expect(implied(["people:admin", "chat:write", "member", "x:admin"], catalog)).toEqual([
      "people:read",
      "people:write",
      "people:admin",
      "chat:read",
      "chat:write",
    ]);
    expect(implied(["docs:read"], catalog)).toEqual(["docs:read"]);
    expect(implied(["docs:bogus"], catalog)).toEqual([]);
    expect(implied(["docs:read"], ["broken"])).toEqual([]);
  });

  test("module_permissions_stay_in_custom_roles", () => {
    const catalog = catalogOf(["procure", "people"]);
    catalog.push("procure:approve", "procure:buy");
    const cases: [string[], string[]][] = [
      [
        ["procure:approve", "people:read"],
        ["people:read", "procure:approve"],
      ],
      [["procure:write"], ["procure:read", "procure:write"]],
      [
        ["procure:admin"],
        ["procure:read", "procure:write", "procure:admin", "procure:approve", "procure:buy"],
      ],
      [["people:admin"], ["people:read", "people:write", "people:admin"]],
    ];
    for (const [granted, expected] of cases) {
      const got = implied(granted, catalog).toSorted();
      const want = [...expected].toSorted();
      expect(got, JSON.stringify(granted)).toEqual(want);
    }
  });

  test("custom_roles_need_a_free_plain_name_and_known_permissions", () => {
    const catalog = catalogOf(["people"]);
    expect(() => checkRole("auditor.v2", ["people:read"], catalog)).not.toThrow();
    expect(() => checkRole("a".repeat(63), [], catalog)).not.toThrow();
    for (const name of ["", "Auditor", "a b", "people:read", "admin", "default-roles-omz", "a".repeat(64)]) {
      const error = thrown(() => checkRole(name, [], catalog));
      expect(error.kind, name).toBe("invalid");
      expect(error.code, name).toBe("invalid_role_name");
      expect(Object.hasOwn(error.fields ?? {}, "name"), name).toBe(true);
    }
    const unknown = thrown(() => checkRole("auditor", ["people:read", "chat:read"], catalog));
    expect(unknown.kind).toBe("invalid");
    expect(unknown.code).toBe("unknown_permission");
    expect(unknown.fields?.["permissions"]).toContain("chat:read");
  });

  test("role_changes_are_the_two_differences", () => {
    const fallback = "default-roles-omz";
    expect(
      roleChanges(
        ["default-roles-omz", "people:read", "auditor", "offline_access"],
        ["admin", "member", "admin", "auditor"],
        fallback,
      ),
    ).toEqual([["admin", "member"], ["people:read"]]);
    expect(roleChanges(["default-roles-omz", "member"], ["guest"], fallback)).toEqual([
      ["guest"],
      ["default-roles-omz", "member"],
    ]);
  });

  test("differences_are_sorted_additions_and_removals", () => {
    expect(differences(["b", "a", "c"], ["d", "c", "a", "d"])).toEqual([["d"], ["b"]]);
    expect(differences([], [])).toEqual([[], []]);
  });

  test("the_default_role_reads_as_member", () => {
    expect(directRoles(["default-roles-omz", "offline_access", "guest"])).toEqual(["guest", "member"]);
    expect(directRoles(["member", "default-roles-x"])).toEqual(["member"]);
  });
});

// These cases check the Access API request and response shapes against its serde-derived types.
// A valid body or query passes extraction and permission checks.
// Without a database, the handler stops at Keycloak with 503 `not_ready`.
// Invalid input gets axum's rejection status, code, and field name.
// The deserializer's wording is not asserted.

const ADA = "0190b5a0-0000-7000-8000-000000000001";

function wire(actor: Actor): Hono<OmzEnv> {
  const state = testState([], { authenticator: fixedAuthenticator(actor) });
  const routes = new Hono<OmzEnv>();
  routes.onError(onError);
  routes.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  routes.get("/api/v1/access/permissions", listPermissions(state));
  routes.post("/api/v1/access/roles", createRole(state));
  routes.put("/api/v1/access/roles/:name", updateRole(state));
  routes.put("/api/v1/access/users/:id/roles", setUserRoles(state));
  routes.get("/api/v1/access/users", listUsers(state));
  routes.post("/api/v1/access/groups", createGroup(state));
  routes.put("/api/v1/access/groups/:id/roles", setGroupRoles(state));
  return routes;
}

const admin = () => wire(Actor.user({ id: ADA, email: "ada@example.com", roles: ["admin"] }));

interface ErrorBody {
  code: string;
  message: string;
  fields?: Record<string, string>;
}

/// The keys a refusal names, sorted: `error.fields`' keys, else those of `keys` its message names (the field path;
/// the wording around it is the library's and is not asserted). `null` when the refusal names no field (`field`
/// is `null`: v0.2.5 refused the value as a whole).
function named(error: ErrorBody, field: string | null, keys: string[]): string[] | null {
  if (field === null) return null;
  const listed = Object.keys(error.fields ?? {});
  if (listed.length > 0) return listed.toSorted();
  return [...new Set([...keys, field])].filter((key) => new RegExp(`\\b${key}\\b`).test(error.message)).toSorted();
}

/// The top-level keys of a JSON body (the fields a refusal could name).
function keysOf(body: unknown): string[] {
  return body !== null && typeof body === "object" && !Array.isArray(body) ? Object.keys(body) : [];
}

/// UserQuery's parameters.
const USER_QUERY = ["search", "first", "max"];

/// The status, error code and error body of one request (`body` sent as JSON).
async function send(
  routes: Hono<OmzEnv>,
  method: string,
  path: string,
  body?: unknown,
): Promise<[number, string, ErrorBody]> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await routes.request(path, init);
  const answer = (await response.json()) as { error: ErrorBody };
  return [response.status, answer.error.code, answer.error];
}

/// Expects every body to get past the extractors (503 `not_ready` at Keycloak).
async function accepted(routes: Hono<OmzEnv>, method: string, path: string, bodies: unknown[]): Promise<void> {
  for (const body of bodies) {
    const [status, code] = await send(routes, method, path, body);
    expect([JSON.stringify(body), status, code]).toEqual([JSON.stringify(body), 503, "not_ready"]);
  }
}

/// Expects every body to be a 422 `invalid_body` naming exactly `field` (`null`: the body as a whole does not fit).
async function refused(
  routes: Hono<OmzEnv>,
  method: string,
  path: string,
  cases: [unknown, string | null][],
): Promise<void> {
  for (const [body, field] of cases) {
    const [status, code, error] = await send(routes, method, path, body);
    expect([JSON.stringify(body), status, code, named(error, field, keysOf(body))]).toEqual([
      JSON.stringify(body),
      422,
      "invalid_body",
      field === null ? null : [field],
    ]);
  }
}

describe("access wire", () => {
  test("new_roles_default_a_missing_description_but_refuse_null", async () => {
    // NewRole: `name: String`, `#[serde(default)] description: String`, `permissions: Vec<String>`.
    const routes = admin();
    await accepted(routes, "POST", "/api/v1/access/roles", [
      { name: "auditor", permissions: [] },
      { name: "auditor", description: "Reads", permissions: [], unknown: 1 },
    ]);
    await refused(routes, "POST", "/api/v1/access/roles", [
      [{ name: "auditor", description: null, permissions: [] }, "description"],
      [{ permissions: [] }, "name"],
      [{ name: "auditor" }, "permissions"],
      [{ name: null, permissions: [] }, "name"],
      [{ name: "auditor", permissions: null }, "permissions"],
      [[], null],
    ]);
  });

  test("role_patches_take_an_absent_or_null_description", async () => {
    // RolePatch: `description: Option<String>`, `permissions: Vec<String>`.
    const routes = admin();
    await accepted(routes, "PUT", "/api/v1/access/roles/auditor", [
      { permissions: [] },
      { description: null, permissions: [] },
      { description: "Reads", permissions: [], name: "ignored" },
    ]);
    await refused(routes, "PUT", "/api/v1/access/roles/auditor", [
      [{}, "permissions"],
      [{ description: "Reads" }, "permissions"],
      [{ description: 5, permissions: [] }, "description"],
    ]);
  });

  test("role_sets_need_their_roles", async () => {
    // SetRoles: `roles: Vec<String>`, for users and for groups.
    const routes = admin();
    for (const path of [`/api/v1/access/users/${ADA}/roles`, `/api/v1/access/groups/${ADA}/roles`]) {
      await accepted(routes, "PUT", path, [{ roles: [] }, { roles: ["guest"], other: true }]);
      await refused(routes, "PUT", path, [
        [{}, "roles"],
        [{ roles: null }, "roles"],
        [{ roles: "guest" }, "roles"],
      ]);
    }
  });

  test("new_groups_take_an_absent_or_null_parent", async () => {
    // NewGroup: `name: String`, `parent_id: Option<Uuid>` (any form `Uuid::parse_str` reads).
    const routes = admin();
    await accepted(routes, "POST", "/api/v1/access/groups", [
      { name: "ops" },
      { name: "ops", parent_id: null },
      { name: "ops", parent_id: ADA },
      { name: "ops", parent_id: `{${ADA.toUpperCase()}}` },
      { name: "ops", parent_id: ADA.replaceAll("-", ""), path: "/ignored" },
    ]);
    await refused(routes, "POST", "/api/v1/access/groups", [
      [{}, "name"],
      [{ parent_id: ADA }, "name"],
      [{ name: "ops", parent_id: "x" }, "parent_id"],
      [{ name: "ops", parent_id: 5 }, "parent_id"],
      [{ name: null }, "name"],
    ]);
  });

  for (const field of ["first", "max"]) {
    test(`user_query_${field}_reads_like_u32_from_str`, async () => {
      // UserQuery: `first: Option<u32>`, `max: Option<u32>` through serde_urlencoded.
      const routes = admin();
      // `%2B` is a plus sign (`+` itself decodes to a space, which `from_str` refuses).
      for (const value of ["0", "%2B7", "007", "4294967295"]) {
        const [status, code] = await send(routes, "GET", `/api/v1/access/users?${field}=${value}`);
        expect([value, status, code]).toEqual([value, 503, "not_ready"]);
      }
      // Refused (400 `bad_request` naming the field): a fraction, an exponent, a sign, an empty value, past u32.
      for (const value of ["1.0", "1e3", "-1", "%2B", "+7", "", "4294967296"]) {
        const [status, code, error] = await send(routes, "GET", `/api/v1/access/users?${field}=${value}`);
        expect([value, status, code, named(error, field, USER_QUERY)]).toEqual([value, 400, "bad_request", [field]]);
      }
      // The query is read before the permission is checked.
      const member = wire(Actor.user({ id: ADA, email: "ada@example.com", roles: ["member"] }));
      const [status, code, error] = await send(member, "GET", `/api/v1/access/users?${field}=1.0`);
      expect([status, code, named(error, field, USER_QUERY)]).toEqual([400, "bad_request", [field]]);
      expect((await send(member, "GET", `/api/v1/access/users?${field}=1`)).slice(0, 2)).toEqual([403, "forbidden"]);
    });
  }

  test("user_query_ignores_unknown_keys_and_takes_an_empty_search", async () => {
    const routes = admin();
    for (const query of ["search=", "search", "limit=1.0", "first=1&max=2&search=ada&x=y"]) {
      expect([query, ...(await send(routes, "GET", `/api/v1/access/users?${query}`)).slice(0, 2)]).toEqual([
        query,
        503,
        "not_ready",
      ]);
    }
  });

  test("permission_views_leave_out_empty_descriptions", async () => {
    // PermissionView: `description` is `skip_serializing_if = "String::is_empty"`; fields in struct order.
    announce({ id: "procure", permissions: { "procure:approve": "Approve orders" }, defaults: {} });
    try {
      const response = await admin().request("/api/v1/access/permissions");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(
        '{"items":[' +
          '{"id":"procure:read","module":"procure","level":"read"},' +
          '{"id":"procure:write","module":"procure","level":"write"},' +
          '{"id":"procure:admin","module":"procure","level":"admin"},' +
          '{"id":"procure:approve","module":"procure","level":"approve","description":"Approve orders"}' +
          '],"next_cursor":null}',
      );
    } finally {
      withdraw("procure");
    }
  });

  test("user_views_keep_struct_order_and_the_query_reaches_keycloak", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const asked: string[] = [];
    const keycloak = new Hono<OmzEnv>();
    keycloak.post("/kc/realms/master/protocol/openid-connect/token", (c) =>
      c.json({ access_token: "t", expires_in: 300 }),
    );
    keycloak.get("/kc/admin/realms/omz/users", (c) => {
      asked.push(new URL(c.req.url).search);
      return c.json([
        {
          id: ADA,
          username: "ada",
          email: "ada@example.com",
          firstName: "Ada",
          lastName: "Lovelace",
          enabled: true,
        },
      ]);
    });
    const config = Config.default();
    config.keycloak = { url: `${serve(keycloak)}/kc`, adminUser: "admin", adminPassword: new Secret("pw") };
    const st = await stateFor(config, db);
    const routes = moduleRoutes(st);
    const reader = newId();
    remember(reader, ["member", "access:read"], Enabled.Yes);
    const auth = { authorization: `Bearer ${await createSession(st, reader)}` };
    for (const [query, sent] of [
      ["", "?briefRepresentation=false&first=0&max=50"],
      ["?first=%2B5&max=0&search=ada", "?briefRepresentation=false&first=5&max=1&search=ada"],
      ["?max=999&search=", "?briefRepresentation=false&first=0&max=200&search="],
    ]) {
      const response = await routes.request(`/api/v1/access/users${query}`, { headers: auth });
      expect([query, response.status]).toEqual([query, 200]);
      expect(await response.text()).toBe(
        `{"items":[{"id":"${ADA}","email":"ada@example.com","name":"Ada Lovelace","enabled":true}],"next_cursor":null}`,
      );
      expect(asked.at(-1)).toBe(sent);
    }
    await st.db().close();
  });
});
