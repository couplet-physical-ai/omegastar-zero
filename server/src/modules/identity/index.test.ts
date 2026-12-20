import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import type { OpenApi, Operation, Parameter } from "../../core/index.ts";
import { withoutAdditions } from "../../core/openapi-testing.ts";
import { testState } from "../../core/testing.ts";
import { router } from "../../server/router.ts";
import { spec } from "./index.ts";

const METHODS = [
  ["GET", "get"],
  ["POST", "post"],
  ["PUT", "put"],
  ["PATCH", "patch"],
  ["DELETE", "delete"],
] as const;

function operations(doc: OpenApi): [string, Operation][] {
  return Object.entries(doc.paths).flatMap(([path, item]) =>
    METHODS.flatMap(([method, key]) => {
      const op = item[key];
      return op === undefined ? [] : [[`${method} ${path}`, op] as [string, Operation]];
    }),
  );
}

function queryNames(op: Operation): string[] {
  return (op.parameters ?? []).flatMap((p: Parameter) => (p.$ref === undefined ? [p.name as string] : []));
}

function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

test("every_route_has_a_named_documented_operation", () => {
  const doc = spec().openapi();
  const found: [string, string][] = operations(doc).map(([route, op]) => {
    expect(op.summary !== undefined && op.summary !== "", route).toBe(true);
    const id = op.operationId as string;
    const tag = (op.tags as string[])[0] as string;
    expect(id.startsWith(`${tag}.`), `${id} is tagged ${tag}`).toBe(true);
    return [id, route];
  });
  found.sort((a, b) => byteOrder(a[0], b[0]) || byteOrder(a[1], b[1]));
  const expected: [string, string][] = [
    ["access.google_lock_get", "GET /api/v1/access/google-lock"],
    ["access.google_lock_set", "PUT /api/v1/access/google-lock"],
    ["access.google_lock_test", "GET /api/v1/access/google-lock/test"],
    ["access.group_member_add", "PUT /api/v1/access/groups/{id}/members/{user_id}"],
    ["access.group_member_remove", "DELETE /api/v1/access/groups/{id}/members/{user_id}"],
    ["access.group_members", "GET /api/v1/access/groups/{id}/members"],
    ["access.group_roles_get", "GET /api/v1/access/groups/{id}/roles"],
    ["access.group_roles_set", "PUT /api/v1/access/groups/{id}/roles"],
    ["access.groups_create", "POST /api/v1/access/groups"],
    ["access.groups_delete", "DELETE /api/v1/access/groups/{id}"],
    ["access.groups_list", "GET /api/v1/access/groups"],
    ["access.permissions", "GET /api/v1/access/permissions"],
    ["access.role_update", "PUT /api/v1/access/roles/{name}"],
    ["access.roles_create", "POST /api/v1/access/roles"],
    ["access.roles_delete", "DELETE /api/v1/access/roles/{name}"],
    ["access.roles_list", "GET /api/v1/access/roles"],
    ["access.user_passkeys_clear", "DELETE /api/v1/access/users/{id}/passkeys"],
    ["access.user_password_reset", "POST /api/v1/access/users/{id}/password"],
    ["access.user_roles", "GET /api/v1/access/users/{id}/roles"],
    ["access.user_roles_set", "PUT /api/v1/access/users/{id}/roles"],
    ["access.user_security", "GET /api/v1/access/users/{id}/security"],
    ["access.users", "GET /api/v1/access/users"],
    ["auth.callback", "GET /api/auth/callback"],
    ["auth.google_start", "GET /api/auth/google/start"],
    ["auth.handoff_claim", "POST /api/auth/handoff/{id}/claim"],
    ["auth.handoff_create", "POST /api/auth/handoff"],
    ["auth.handoff_open", "GET /api/auth/handoff/{id}/open"],
    ["auth.login", "POST /api/auth/login"],
    ["auth.logout", "POST /api/auth/logout"],
    ["auth.me", "GET /api/me"],
    ["auth.passkey_start", "GET /api/auth/passkey/start"],
    ["auth.providers", "GET /api/auth/providers"],
    ["keys.create", "POST /api/keys"],
    ["keys.delete", "DELETE /api/keys/{id}"],
    ["keys.list", "GET /api/keys"],
    ["me.passkey_delete", "DELETE /api/me/passkeys/{id}"],
    ["me.passkey_register", "POST /api/me/passkeys/register"],
    ["me.passkey_rename", "PATCH /api/me/passkeys/{id}"],
    ["me.passkeys_list", "GET /api/me/passkeys"],
    ["me.password_remove", "DELETE /api/me/password"],
    ["me.password_set", "POST /api/me/password"],
    ["me.security", "GET /api/me/security"],
  ];
  expect(found).toEqual(expected);
});

test("query_and_path_parameters_are_documented", () => {
  const doc = spec().openapi();
  const ops = operations(doc);
  const find = (route: string): Operation => {
    const hit = ops.find(([r]) => r === route);
    expect(hit, route).toBeDefined();
    return (hit as [string, Operation])[1];
  };
  const names = (route: string): string[] => queryNames(find(route));
  expect(names("GET /api/v1/access/users")).toEqual(["search", "first", "max"]);
  expect(names("GET /api/auth/callback")).toEqual(["code", "state", "error", "kc_action_status"]);
  expect(names("DELETE /api/v1/access/groups/{id}/members/{user_id}")).toEqual(["id", "user_id"]);
  const list = find("GET /api/me/passkeys");
  const page = (list.parameters as Parameter[]).map((p) => [p["name"], p["in"], p["required"]]);
  expect(page).toEqual([
    ["limit", "query", false],
    ["cursor", "query", false],
  ]);
  const schemas = doc.components?.schemas ?? {};
  for (const schema of ["Me", "KeyView", "RoleView", "KcGroup", "UserView", "Login", "RolePatch", "GroupRoles"]) {
    expect(Object.hasOwn(schemas, schema), schema).toBe(true);
  }
});

test("the_document_carries_the_running_version_and_is_a_fresh_copy", () => {
  const first = spec().openapi();
  first.info.title = "changed";
  const second = spec().openapi();
  expect(second.info.title).toBe("omz-identity");
  expect(second.info.version).not.toBe("");
});

test("every_documented_operation_is_mounted", () => {
  const state = testState([spec()]);
  const app = spec().routes(state);
  const mounted = new Set(
    app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`),
  );
  const documented = operations(spec().openapi()).map(([route]) => route.replace(/\{([^}*]+)\}/g, ":$1"));
  for (const route of documented) {
    expect(mounted.has(route), route).toBe(true);
  }
  // And nothing beyond them, apart from the Keycloak proxy (any method).
  expect([...mounted].toSorted()).toEqual(documented.toSorted());
  const any = app.routes.filter((r) => r.method === "ALL").map((r) => r.path);
  expect(any).toContain("/kc");
  expect(any).toContain("/kc/*");
});

test("other_methods_on_a_route_answer_405_with_allow", async () => {
  // The 405 comes from core's router (axum's `MethodRouter`), from the methods this module mounts per path.
  const state = testState([spec()]);
  const app = router(state);
  const cases: [string, string, string][] = [
    ["PUT", "/api/auth/login", "POST"],
    ["POST", "/api/me", "GET,HEAD"],
    ["GET", "/api/me/passkeys/x", "PATCH,DELETE"],
    ["DELETE", "/api/keys", "GET,HEAD,POST"],
    ["GET", "/api/v1/access/roles/r", "DELETE,PUT"],
    ["GET", "/api/v1/access/groups/g/members/u", "PUT,DELETE"],
  ];
  for (const [method, path, allow] of cases) {
    const response = await app.request(path, { method });
    expect(response.status, `${method} ${path}`).toBe(405);
    expect(response.headers.get("allow")).toBe(allow);
    expect(await response.text()).toBe("");
  }
});

test("the_proxy_needs_a_path_after_kc_slash", async () => {
  // The composed router matches `/kc/{*rest}` only when `rest` is nonempty.
  // Neither `/kc/` nor `/kc` matches a route.
  // Deeper paths reach the proxy, which errors when no Keycloak URL is configured.
  const app = router(testState([spec()]));
  expect((await app.request("/kc/", { method: "GET" })).status).toBe(404);
  for (const path of ["/kc", "/kc/a", "/kc/a/b"]) {
    const response = await app.request(path, { method: "GET" });
    const body = (await response.json()) as { error: { code: string } };
    expect([path, response.status, body.error.code]).toEqual([path, 503, "keycloak_not_configured"]);
  }
});

test("the_document_equals_the_v0_2_5_golden", () => {
  const golden = JSON.parse(readFileSync(new URL("../../../../tests/parity/golden/openapi-access.json", import.meta.url), "utf8"));
  // The golden is v0.2.5's; what the module added since is left out.
  const doc = withoutAdditions(spec().openapi(), "access") as { info: { version: string } };
  doc.info.version = "<version>";
  expect(doc).toEqual(golden);
});
