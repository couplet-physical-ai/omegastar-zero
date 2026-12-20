// Covers catalogue, request, grant, approval, and notification workflows.
// Proxy tests live in connections-proxy.test.ts.

import { describe, expect, test } from "bun:test";
import type { Hono } from "hono";

import { Actor, type AppState, Config, Db, newId, type OmzEnv, type OpenApi, Secret } from "../../core/index.ts";
import { TempDb, moduleApp, testState } from "../../core/testing.ts";
import { forgetUser, userGroups } from "../identity/index.ts";
import { spec as notifySpec } from "../notify/index.ts";
import { cacheGroupsForTest, groupIds } from "./access.ts";
import { spec } from "./index.ts";

type Json = Record<string, unknown> & { [key: string]: any };

/// `connection_payload!`: a connection body with an `auth_parameter` that is `null` when absent.
function connectionPayload(
  name: string,
  slug: string,
  description: string,
  baseUrl: string,
  authKind: string,
  authParameter: string | null,
): Json {
  return {
    name,
    slug,
    description,
    base_url: baseUrl,
    auth_kind: authKind,
    auth_parameter: authParameter,
  };
}

function operationIds(doc: OpenApi): string[] {
  const ids: string[] = [];
  for (const path of Object.values(doc.paths as Record<string, Record<string, { operationId?: string }>>)) {
    for (const method of ["get", "post", "put", "delete"]) {
      const operationId = path[method]?.operationId;
      if (operationId !== undefined) ids.push(operationId);
    }
  }
  return ids;
}

// ---- state and requests ----

/// Supplies the actor for the request in flight.
/// Rust tests put the actor in request extensions and called the router directly.
/// Here the state's authenticator supplies it. Requests run one at a time.
let currentActor: Actor = Actor.anonymous();

interface Harness {
  state: AppState;
  app: Hono<OmzEnv>;
}

async function attached(url: string): Promise<Harness> {
  return attachedWithConfig(url, Config.default());
}

async function attachedWithConfig(url: string, config: Config): Promise<Harness> {
  const state = testState([spec()], { config, authenticator: () => Promise.resolve(currentActor) });
  await state.attachDb(await Db.connect(url));
  return { state, app: moduleApp(state, [spec()]) };
}

/// `AppState::new(config, vec![spec(), omz_notify::spec()], …)`; only the connections routes are called.
async function withNotifications(url: string, config: Config): Promise<Harness> {
  const state = testState([spec(), notifySpec()], { config, authenticator: () => Promise.resolve(currentActor) });
  await state.attachDb(await Db.connect(url));
  return { state, app: moduleApp(state, [spec()]) };
}

function user(id: string, roles: string[]): Actor {
  return Actor.user({ id, email: `${id}@example.test`, roles });
}

interface TestRequest {
  actor: Actor;
  method: string;
  uri: string;
  payload: unknown;
  headers: Record<string, string>;
}

async function sendJson(h: Harness, actor: Actor, method: string, uri: string, payload: unknown): Promise<Response> {
  return sendWithHeaders(h, { actor, method, uri, payload, headers: {} });
}

async function sendEmpty(h: Harness, actor: Actor, method: string, uri: string): Promise<Response> {
  return sendWithHeaders(h, { actor, method, uri, payload: undefined, headers: {} });
}

async function sendWithHeaders(h: Harness, request: TestRequest): Promise<Response> {
  const headers = new Headers();
  if (request.payload !== undefined) headers.set("content-type", "application/json");
  for (const [name, value] of Object.entries(request.headers)) headers.append(name, value);
  const init: RequestInit = { method: request.method, headers };
  if (request.payload !== undefined) init.body = JSON.stringify(request.payload);
  currentActor = request.actor;
  return h.app.request(`http://localhost${request.uri}`, init);
}

async function jsonResponse(response: Response): Promise<Json> {
  return (await response.json()) as Json;
}

async function createConnection(h: Harness, baseUrl: string, authKind: string): Promise<string> {
  return createConnectionWithAuth(h, baseUrl, "files", authKind, null);
}

async function createConnectionWithAuth(
  h: Harness,
  baseUrl: string,
  slug: string,
  authKind: string,
  authParameter: string | null,
): Promise<string> {
  const adminId = newId();
  await cacheGroupsForTest(adminId, []);
  const admin = user(adminId, ["admin"]);
  const response = await sendJson(h, admin, "POST", "/api/v1/connections", {
    name: `${slug} service`,
    slug,
    description: "Shared files",
    base_url: baseUrl,
    auth_kind: authKind,
    auth_parameter: authParameter,
  });
  expect(response.status).toBe(201);
  return (await jsonResponse(response))["slug"] as string;
}

async function requestAccess(h: Harness, actor: Actor, slug: string, level: string, reason: string): Promise<Response> {
  return sendJson(h, actor, "POST", "/api/v1/connections/requests", { connection_slug: slug, level, reason });
}

async function requestList(h: Harness, actor: Actor, status: string): Promise<Json[]> {
  const response = await sendWithHeaders(h, {
    actor,
    method: "GET",
    uri: `/api/v1/connections/requests?status=${status}`,
    payload: undefined,
    headers: {},
  });
  expect(response.status).toBe(200);
  return pageItems(await jsonResponse(response));
}

/// The `items` of a list response, which is never paged here.
function pageItems(page: Json): Json[] {
  expect(page["next_cursor"]).toBeNull();
  return page["items"] as Json[];
}

async function createPendingRequest(h: Harness, requester: Actor, slug: string): Promise<string> {
  for (const reason of ["", "  "]) {
    const response = await requestAccess(h, requester, slug, "read", reason);
    expect(response.status).toBe(400);
  }
  const oversizedReason = "x".repeat(2001);
  let response = await requestAccess(h, requester, slug, "read", oversizedReason);
  expect(response.status).toBe(400);

  const maximumReason = "x".repeat(2000);
  response = await requestAccess(h, requester, slug, "read", maximumReason);
  expect(response.status).toBe(201);
  const created = await jsonResponse(response);
  expect(created["status"]).toBe("pending");
  expect((created["reason"] as string).length).toBe(2000);
  expect(created["can_decide"]).toBe(false);
  expect(created["can_withdraw"]).toBe(true);
  return created["id"] as string;
}

async function assertPendingRequestViews(
  h: Harness,
  requester: Actor,
  directApprover: Actor,
  groupApprover: Actor,
  outsider: Actor,
): Promise<void> {
  const requesterView = await requestList(h, requester, "pending");
  expect(requesterView.length).toBe(1);
  expect(requesterView[0]!["can_decide"]).toBe(false);
  expect(requesterView[0]!["can_withdraw"]).toBe(true);

  const directView = await requestList(h, directApprover, "pending");
  expect(directView[0]!["can_decide"]).toBe(true);
  expect(directView[0]!["can_withdraw"]).toBe(false);
  const groupView = await requestList(h, groupApprover, "pending");
  expect(groupView.length).toBe(1);
  const outsiderView = await requestList(h, outsider, "pending");
  expect(outsiderView.length).toBe(0);

  const invalidFilter = await sendEmpty(h, requester, "GET", "/api/v1/connections/requests?status=unknown");
  expect(invalidFilter.status).toBe(400);
}

async function approveRequestAsGroupMember(
  h: Harness,
  requestId: string,
  outsider: Actor,
  approver: Actor,
): Promise<Json> {
  const path = `/api/v1/connections/requests/${requestId}/approve`;
  let response = await sendJson(h, outsider, "POST", path, { level: "read", expires_at: null });
  expect(response.status).toBe(403);
  response = await sendJson(h, approver, "POST", path, { level: "read", expires_at: null });
  expect(response.status).toBe(200);
  return jsonResponse(response);
}

async function denyAccessRequest(h: Harness, admin: Actor, slug: string): Promise<void> {
  let response = await requestAccess(h, admin, slug, "write", "Update files");
  expect(response.status).toBe(201);
  const requestId = (await jsonResponse(response))["id"] as string;
  response = await sendJson(h, admin, "POST", `/api/v1/connections/requests/${requestId}/deny`, {});
  expect(response.status).toBe(200);
  expect((await jsonResponse(response))["status"]).toBe("denied");
  expect((await requestList(h, admin, "denied")).length).toBe(1);
}

// ---- local Keycloak mocks ----

type Server = ReturnType<typeof Bun.serve>;

function tokenAnswer(): Response {
  return Response.json({ access_token: "mock-token", expires_in: 300 });
}

/// A Keycloak that hands out a token and lists one group for every user, counting the group lookups.
function startLocalKeycloak(groupId: string): { url: string; groupHits: { count: number }; server: Server } {
  const groupHits = { count: 0 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/realms/master/protocol/openid-connect/token") {
        return request.method === "POST" ? tokenAnswer() : new Response(null, { status: 405 });
      }
      if (/^\/admin\/realms\/omz\/users\/[^/]+\/groups$/.test(path)) {
        if (request.method !== "GET") return new Response(null, { status: 405 });
        groupHits.count += 1;
        return Response.json([{ id: groupId, name: "operations", path: "/operations" }]);
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, groupHits, server };
}

function keycloakConfig(url: string): Config {
  const config = Config.default();
  config.keycloak = { url, adminUser: "mock-admin", adminPassword: new Secret("mock-password") };
  return config;
}

/// Keycloak user representations of `ids`.
function directoryUsers(ids: string[]): Json[] {
  return ids.map((id) => ({ id, email: `${id}@example.test`, enabled: true }));
}

/// A Keycloak directory: `admins` hold `admin`, `leads` every other role, and `group` has the given members.
function directoryKeycloak(
  admins: string[],
  leads: string[],
  group: [string, string[]],
): { config: Config; server: Server } {
  const [groupId, members] = group;
  const [adminUsers, leadUsers, memberUsers] = [directoryUsers(admins), directoryUsers(leads), directoryUsers(members)];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/realms/master/protocol/openid-connect/token") {
        return request.method === "POST" ? tokenAnswer() : new Response(null, { status: 405 });
      }
      const role = /^\/admin\/realms\/omz\/roles\/([^/]+)\/users$/.exec(path);
      if (role !== null) {
        if (request.method !== "GET") return new Response(null, { status: 405 });
        return Response.json(decodeURIComponent(role[1]!) === "admin" ? adminUsers : leadUsers);
      }
      const listed = /^\/admin\/realms\/omz\/groups\/([^/]+)\/members$/.exec(path);
      if (listed !== null) {
        if (request.method !== "GET") return new Response(null, { status: 405 });
        return listed[1]!.toLowerCase() === groupId
          ? Response.json(memberUsers)
          : new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { config: keycloakConfig(`http://127.0.0.1:${server.port}`), server };
}

// ---- admin routes and grants ----

interface GrantTest {
  slug: string;
  target_kind: string;
  target_id: string;
  level: string;
}

async function createGrant(h: Harness, actor: Actor, grant: GrantTest): Promise<Json> {
  const response = await sendJson(h, actor, "POST", "/api/v1/connections/grants", {
    connection_slug: grant.slug,
    target_kind: grant.target_kind,
    target_id: grant.target_id,
    level: grant.level,
    expires_at: null,
  });
  expect(response.status).toBe(201);
  return jsonResponse(response);
}

async function createCatalogueSummary(h: Harness, admin: Actor): Promise<void> {
  const response = await sendJson(
    h,
    admin,
    "POST",
    "/api/v1/connections",
    connectionPayload("File service", "file-service", "Shared files", "https://files.example.test", "none", null),
  );
  expect(response.status).toBe(201);
  const created = await jsonResponse(response);
  expect(created["auth_kind"]).toBe("none");
  expect(created["secret_set"]).toBe(false);
  expect(created["my_access"]).toBeNull();
  expect("secret" in created).toBe(false);
  expect(created["id"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
}

async function updateCatalogueSummary(h: Harness, admin: Actor): Promise<void> {
  const response = await sendJson(
    h,
    admin,
    "PUT",
    "/api/v1/connections/file-service",
    connectionPayload("Files", "file-service", "Updated description", "https://files.example.test", "none", null),
  );
  expect(response.status).toBe(200);
  expect((await jsonResponse(response))["name"]).toBe("Files");
}

async function setAndListApprovers(h: Harness, admin: Actor, approverId: string): Promise<void> {
  let response = await sendJson(h, admin, "PUT", "/api/v1/connections/file-service/approvers", {
    people: [approverId],
    groups: [],
  });
  expect(response.status).toBe(200);
  const set = pageItems(await jsonResponse(response));
  expect(set[0]!["target_id"]).toBe(approverId);
  response = await sendEmpty(h, admin, "GET", "/api/v1/connections/file-service/approvers");
  expect(response.status).toBe(200);
  const listed = pageItems(await jsonResponse(response));
  expect(listed.length).toBe(1);
  expect(listed[0]!["target_kind"]).toBe("person");
}

async function setupAdminConnection(h: Harness, admin: Actor, approverId: string): Promise<void> {
  await createCatalogueSummary(h, admin);
  await updateCatalogueSummary(h, admin);
  await setAndListApprovers(h, admin, approverId);
}

async function grantList(h: Harness, actor: Actor): Promise<Json[]> {
  const response = await sendEmpty(h, actor, "GET", "/api/v1/connections/grants?connection_slug=file-service");
  const status = response.status;
  const body = await response.text();
  expect(status, body).toBe(200);
  return pageItems(JSON.parse(body) as Json);
}

async function assertGrantVisibility(
  h: Harness,
  memberId: string,
  approverId: string,
  outsiderId: string,
): Promise<void> {
  const memberGrants = await grantList(h, user(memberId, ["connections:read"]));
  expect(memberGrants.length).toBe(2);
  expect(memberGrants.every((grant) => grant["can_revoke"] === false)).toBe(true);

  const approverGrants = await grantList(h, user(approverId, ["connections:read"]));
  expect(approverGrants.length).toBe(3);
  expect(approverGrants.every((grant) => grant["can_revoke"] === true)).toBe(true);

  const outsiderGrants = await grantList(h, user(outsiderId, ["connections:read"]));
  expect(outsiderGrants.length).toBe(0);
}

async function assertCatalogueAccess(h: Harness, member: Actor): Promise<void> {
  const catalogueResponse = await sendEmpty(h, member, "GET", "/api/v1/connections");
  expect(catalogueResponse.status).toBe(200);
  const catalogue = await jsonResponse(catalogueResponse);
  expect(catalogue["can_admin"]).toBe(false);
  expect(catalogue["items"][0]["auth_kind"]).toBe("none");
  expect(catalogue["items"][0]["my_access"]).toBe("write");

  const single = await sendEmpty(h, member, "GET", "/api/v1/connections/file-service");
  expect(single.status).toBe(200);
  expect((await jsonResponse(single))["my_access"]).toBe("write");
}

async function assertReadOnlyAccess(h: Harness, readerId: string): Promise<void> {
  const accessResponse = await sendEmpty(h, user(readerId, ["connections:read"]), "GET", "/api/v1/connections/my-access");
  const access = pageItems(await jsonResponse(accessResponse));
  expect(access.length).toBe(1);
  expect(access[0]!["level"]).toBe("read");
  const catalogue = await sendEmpty(h, user(readerId, ["connections:read"]), "GET", "/api/v1/connections");
  expect((await jsonResponse(catalogue))["items"][0]["my_access"]).toBe("read");
}

async function assertEffectiveAccess(h: Harness, memberId: string): Promise<void> {
  const accessResponse = await sendEmpty(h, user(memberId, ["connections:read"]), "GET", "/api/v1/connections/my-access");
  expect(accessResponse.status).toBe(200);
  const access = pageItems(await jsonResponse(accessResponse));
  expect(access.length).toBe(1);
  expect(access[0]!["level"]).toBe("write");
  await assertCatalogueAccess(h, user(memberId, ["connections:read"]));
}

async function revokeTestGrants(h: Harness, memberId: string, approverId: string, grantIds: string[]): Promise<void> {
  const denied = await sendEmpty(
    h,
    user(memberId, ["connections:read"]),
    "DELETE",
    `/api/v1/connections/grants/${grantIds[1]}`,
  );
  expect(denied.status).toBe(403);
  for (const grantId of grantIds) {
    const revoked = await sendEmpty(
      h,
      user(approverId, ["connections:read"]),
      "DELETE",
      `/api/v1/connections/grants/${grantId}`,
    );
    expect(revoked.status).toBe(204);
  }
  const access = await sendEmpty(h, user(memberId, ["connections:read"]), "GET", "/api/v1/connections/my-access");
  expect(pageItems(await jsonResponse(access)).length).toBe(0);
}

async function deleteTestConnection(h: Harness, admin: Actor): Promise<void> {
  const obsolete = await createConnection(h, "https://old.example.test", "none");
  const deleted = await sendEmpty(h, admin, "DELETE", `/api/v1/connections/${obsolete}`);
  expect(deleted.status).toBe(204);
  const missing = await sendEmpty(h, admin, "GET", `/api/v1/connections/${obsolete}`);
  expect(missing.status).toBe(404);
}

// ---- validation inputs ----

function invalidIdentityInputs(): Json[] {
  const longName = "n".repeat(201);
  const longSlug = "a".repeat(69);
  const longDescription = "d".repeat(4001);
  return [
    connectionPayload(" ", "empty-name", "", "https://files.example.test", "none", null),
    connectionPayload(longName, "long-name", "", "https://files.example.test", "none", null),
    connectionPayload("Files", "", "", "https://files.example.test", "none", null),
    connectionPayload("Files", "UpperCase", "", "https://files.example.test", "none", null),
    connectionPayload("Files", longSlug, "", "https://files.example.test", "none", null),
    connectionPayload("Files", "bad_slug", "", "https://files.example.test", "none", null),
    connectionPayload("Files", "long-description", longDescription, "https://files.example.test", "none", null),
  ];
}

function invalidUrlInputs(): Json[] {
  return [
    connectionPayload("Files", "ftp-url", "", "ftp://files.example.test", "none", null),
    connectionPayload("Files", "missing-host", "", "http://", "none", null),
    connectionPayload("Files", "username-url", "", "https://person@files.example.test", "none", null),
    connectionPayload("Files", "password-url", "", "https://:secret@files.example.test", "none", null),
    connectionPayload("Files", "query-url", "", "https://files.example.test?key=value", "none", null),
    connectionPayload("Files", "fragment-url", "", "https://files.example.test#section", "none", null),
  ];
}

function invalidAuthInputs(): Json[] {
  return [
    connectionPayload("Files", "bad-header", "", "https://files.example.test", "header", "Bad Header"),
    connectionPayload("Files", "missing-header", "", "https://files.example.test", "header", null),
    connectionPayload("Files", "missing-query", "", "https://files.example.test", "query", null),
    connectionPayload("Files", "blank-query", "", "https://files.example.test", "query", "  "),
    connectionPayload("Files", "extra-auth", "", "https://files.example.test", "none", "token"),
  ];
}

function invalidConnectionInputs(): Json[] {
  return [...invalidIdentityInputs(), ...invalidUrlInputs(), ...invalidAuthInputs()];
}

async function assertInvalidConnectionInputs(h: Harness, admin: Actor): Promise<void> {
  for (const [index, input] of invalidConnectionInputs().entries()) {
    const response = await sendJson(h, admin, "POST", "/api/v1/connections", input);
    expect(response.status, `invalid case ${index}: ${JSON.stringify(input)}`).toBe(400);
  }
}

async function assertValidConnectionBoundaries(h: Harness, admin: Actor): Promise<void> {
  const longName = "n".repeat(200);
  const longSlug = "a".repeat(68);
  const description = "d".repeat(4000);
  let response = await sendJson(
    h,
    admin,
    "POST",
    "/api/v1/connections",
    connectionPayload(longName, longSlug, description, "https://files.example.test", "none", null),
  );
  expect(response.status).toBe(201);
  response = await sendJson(
    h,
    admin,
    "POST",
    "/api/v1/connections",
    connectionPayload("Query service", "query-service", "", "https://files.example.test", "query", "access_token"),
  );
  expect(response.status).toBe(201);
}

// ---- notifications ----

type Notice = [string, string, string, string | null, string];

/// Every notification so far as (person, kind, title, subtitle, body).
async function notices(h: Harness): Promise<Notice[]> {
  const rows = await h.state
    .db()
    .sql.unsafe("SELECT person_id, kind, title, subtitle, body FROM omz.notify_inbox ORDER BY id");
  return rows.map((row) => [
    row["person_id"] as string,
    row["kind"] as string,
    row["title"] as string,
    (row["subtitle"] as string | null) ?? null,
    row["body"] as string,
  ]);
}

async function newRequest(h: Harness, actor: Actor, slug: string, reason: string): Promise<string> {
  const response = await requestAccess(h, actor, slug, "write", reason);
  return (await jsonResponse(response))["id"] as string;
}

/// `Vec<Uuid>::sort_unstable`: byte order, the order of the lower-case hyphenated text.
function sorted(ids: string[]): string[] {
  return ids.toSorted();
}

async function notified(h: Harness): Promise<string[]> {
  return sorted((await notices(h)).map((row) => row[0]));
}

async function close(h: Harness): Promise<void> {
  await h.state.db().close();
}

describe("connections api", () => {
  test("module_openapi_lists_supported_connections_operations", () => {
    const actual = operationIds(spec().openapi()).toSorted();
    const expected = [
      "connections.approvers_list",
      "connections.approvers_set",
      "connections.call_log",
      "connections.create",
      "connections.delete",
      "connections.get",
      "connections.grant_create",
      "connections.grant_revoke",
      "connections.grants_list",
      "connections.list",
      "connections.my_access",
      "connections.proxy",
      "connections.proxy_path",
      "connections.proxy_root",
      "connections.request_access",
      "connections.request_approve",
      "connections.request_deny",
      "connections.request_withdraw",
      "connections.requests_list",
      "connections.secret_set",
      "connections.update",
    ].toSorted();
    expect(actual).toEqual(expected);
  });

  test("postgres_request_lifecycle_approves_and_denies_access", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const h = await attached(temp.url);
    const admin = user(newId(), ["admin"]);
    const approverId = newId();
    const requesterId = newId();
    const outsiderId = newId();
    const groupApproverId = newId();
    const approverGroup = newId();
    const connection = await createConnection(h, "https://files.example.test", "none");
    await cacheGroupsForTest(requesterId, []);
    await cacheGroupsForTest(outsiderId, []);
    await cacheGroupsForTest(groupApproverId, [approverGroup]);
    const response = await sendJson(h, admin, "PUT", `/api/v1/connections/${connection}/approvers`, {
      people: [approverId],
      groups: [approverGroup],
    });
    expect(response.status).toBe(200);

    const requester = user(requesterId, ["connections:read"]);
    const directApprover = user(approverId, ["connections:read"]);
    const groupApprover = user(groupApproverId, ["connections:read"]);
    const outsider = user(outsiderId, ["connections:read"]);
    const requestId = await createPendingRequest(h, requester, connection);
    await assertPendingRequestViews(h, requester, directApprover, groupApprover, outsider);

    const approval = await approveRequestAsGroupMember(h, requestId, outsider, groupApprover);
    expect(approval["status"]).toBe("approved");
    expect(approval["decided_by"]).toBe(groupApproverId);
    const requesterView = await requestList(h, requester, "approved");
    expect(requesterView.length).toBe(1);
    expect(requesterView[0]!["can_decide"]).toBe(false);
    expect(requesterView[0]!["can_withdraw"]).toBe(false);
    expect(requesterView[0]!["decided_by"]).toBe(groupApproverId);
    expect((await requestList(h, directApprover, "approved"))[0]!["can_decide"]).toBe(true);
    await denyAccessRequest(h, admin, connection);

    await close(h);
    await temp.drop();
  });

  test("postgres_requesters_withdraw_only_their_own_pending_requests", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const h = await attached(temp.url);
    const admin = user(newId(), ["admin"]);
    const requesterId = newId();
    await cacheGroupsForTest(requesterId, []);
    const connection = await createConnection(h, "https://files.example.test", "none");
    const requester = user(requesterId, ["connections:read"]);
    let response = await requestAccess(h, requester, connection, "read", "Reports");
    const id = (await jsonResponse(response))["id"] as string;
    const path = `/api/v1/connections/requests/${id}`;
    const byAdmin = await sendEmpty(h, admin, "DELETE", path);
    expect(byAdmin.status).toBe(404);
    const withdrawn = await sendEmpty(h, requester, "DELETE", path);
    expect(withdrawn.status).toBe(204);
    expect(await requestList(h, admin, "pending")).toEqual([]);
    const again = await sendEmpty(h, requester, "DELETE", path);
    expect(again.status).toBe(404);
    response = await requestAccess(h, requester, connection, "write", "Upload");
    const decided = (await jsonResponse(response))["id"] as string;
    response = await sendJson(h, admin, "POST", `/api/v1/connections/requests/${decided}/deny`, {});
    expect(response.status).toBe(200);
    const late = await sendEmpty(h, requester, "DELETE", `/api/v1/connections/requests/${decided}`);
    expect(late.status).toBe(409);
    expect((await jsonResponse(late))["error"]["code"]).toBe("request_already_decided");
    const [audits] = await h.state
      .db()
      .sql.unsafe("SELECT count(*) FROM omz.audit_log WHERE action = 'connections.request.withdraw'");
    expect(Number(audits!["count"])).toBe(1);
    await close(h);
    await temp.drop();
  });

  test("group_membership_is_loaded_from_keycloak_and_cached", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const personId = newId();
    const groupId = newId();
    const { url, groupHits, server } = startLocalKeycloak(groupId);
    const h = await attachedWithConfig(temp.url, keycloakConfig(url));

    const groups = await groupIds(h.state, personId);
    expect(groups).toEqual([groupId]);
    expect(groupHits.count).toBe(1);
    expect(await groupIds(h.state, personId)).toEqual([groupId]);
    expect(groupHits.count).toBe(1);

    await server.stop(true);
    await close(h);
    await temp.drop();
  });

  test("concurrent_misses_share_one_keycloak_read", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const personId = newId();
    const groupId = newId();
    const { url, groupHits, server } = startLocalKeycloak(groupId);
    const h = await attachedWithConfig(temp.url, keycloakConfig(url));

    const gone = new AbortController();
    const leaving = groupIds(h.state, personId, gone.signal).then(
      () => "answered",
      () => "aborted",
    );
    gone.abort();
    const answers = await Promise.all(Array.from({ length: 8 }, () => groupIds(h.state, personId)));
    expect(answers).toEqual(Array.from({ length: 8 }, () => [groupId]));
    expect(await leaving).toBe("aborted");
    expect(groupHits.count).toBe(1);
    expect(await groupIds(h.state, personId)).toEqual([groupId]);
    expect(groupHits.count).toBe(1);

    await server.stop(true);
    await close(h);
    await temp.drop();
  });

  test("group_ids_come_from_the_groups_cache_every_module_shares", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const personId = newId();
    const groupId = newId();
    const { url, groupHits, server } = startLocalKeycloak(groupId);
    const h = await attachedWithConfig(temp.url, keycloakConfig(url));

    expect(await groupIds(h.state, personId)).toEqual([groupId]);
    expect((await userGroups(h.state, personId)).map((group) => group.path)).toEqual(["/operations"]);
    expect(groupHits.count).toBe(1);
    // A change made through the app drops them for connections too.
    forgetUser(personId);
    expect(await groupIds(h.state, personId)).toEqual([groupId]);
    expect(groupHits.count).toBe(2);

    forgetUser(personId);
    await server.stop(true);
    await close(h);
    await temp.drop();
  });

  test("admin_routes_and_grant_views_report_effective_access", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const h = await attached(temp.url);
    const adminId = newId();
    const admin = user(adminId, ["admin"]);
    const approverId = newId();
    const memberId = newId();
    const readerId = newId();
    const outsiderId = newId();
    const groupId = newId();
    await cacheGroupsForTest(adminId, []);
    await cacheGroupsForTest(approverId, []);
    await cacheGroupsForTest(memberId, [groupId]);
    await cacheGroupsForTest(readerId, []);
    await cacheGroupsForTest(outsiderId, []);

    await setupAdminConnection(h, admin, approverId);
    const personGrant = await createGrant(h, admin, {
      slug: "file-service",
      target_kind: "person",
      target_id: memberId,
      level: "read",
    });
    const groupGrant = await createGrant(h, admin, {
      slug: "file-service",
      target_kind: "group",
      target_id: groupId,
      level: "write",
    });
    expect(personGrant["can_revoke"]).toBe(true);
    const readerGrant = await createGrant(h, admin, {
      slug: "file-service",
      target_kind: "person",
      target_id: readerId,
      level: "read",
    });
    const grantIds = [personGrant["id"] as string, groupGrant["id"] as string, readerGrant["id"] as string];

    await assertGrantVisibility(h, memberId, approverId, outsiderId);
    await assertEffectiveAccess(h, memberId);
    await assertReadOnlyAccess(h, readerId);
    await revokeTestGrants(h, memberId, approverId, grantIds);
    await deleteTestConnection(h, admin);

    await close(h);
    await temp.drop();
  });

  test("connection_api_validates_metadata_urls_and_auth_parameters", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const h = await attached(temp.url);
    const adminId = newId();
    await cacheGroupsForTest(adminId, []);
    const admin = user(adminId, ["admin"]);
    await assertInvalidConnectionInputs(h, admin);
    await assertValidConnectionBoundaries(h, admin);
    await close(h);
    await temp.drop();
  });

  test("requests_without_approvers_go_to_the_admins", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const [ada, carl, mara] = [newId(), newId(), newId()];
    const { config, server } = directoryKeycloak([ada, mara], [ada, carl], [newId(), []]);
    const h = await withNotifications(temp.url, config);
    const slug = await createConnection(h, "https://files.example.test", "none");
    const response = await requestAccess(h, user(mara, ["connections:read"]), slug, "read", "Quarterly report");
    expect(response.status).toBe(201);
    const requestId = (await jsonResponse(response))["id"] as string;
    const people = sorted((await notices(h)).map((row) => row[0]));
    expect(people).toEqual(sorted([ada, carl]));
    const [, kind, title, subtitle, body] = (await notices(h))[0]!;
    expect([kind, title, subtitle, body]).toEqual([
      "connections.request",
      "Someone asks for access",
      "files service · read access",
      "Quarterly report",
    ]);
    const [row] = await h.state.db().sql.unsafe("SELECT data FROM omz.notify_inbox LIMIT 1");
    expect(row!["data"]).toEqual({ request_id: requestId, connection: slug, level: "read" });
    await close(h);
    const unreachable = await withNotifications(temp.url, Config.default());
    const again = await requestAccess(unreachable, user(mara, ["connections:read"]), slug, "read", "Again");
    expect(again.status).toBe(201);
    expect((await notices(unreachable)).length).toBe(2);
    await close(unreachable);
    await server.stop(true);
    await temp.drop();
  });

  test("approvers_hear_of_requests_and_requesters_of_decisions", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const [ada, lead, member, mara] = [newId(), newId(), newId(), newId()];
    const team = newId();
    const { config, server } = directoryKeycloak([ada], [], [team, [member, mara]]);
    const h = await withNotifications(temp.url, config);
    const slug = await createConnection(h, "https://files.example.test", "none");
    const admin = user(ada, ["admin"]);
    const path = `/api/v1/connections/${slug}/approvers`;
    const approvers = { people: [lead, mara], groups: [team] };
    expect((await sendJson(h, admin, "PUT", path, approvers)).status).toBe(200);
    const requester = user(mara, ["connections:read"]);
    const id = await newRequest(h, requester, slug, "Uploads");
    expect(await notified(h)).toEqual(sorted([lead, member]));
    const approve = `/api/v1/connections/requests/${id}/approve`;
    const approved = await sendJson(h, admin, "POST", approve, { level: "read" });
    expect(approved.status).toBe(200);
    let last = (await notices(h)).pop()!;
    const body = "Someone approved your read access.";
    expect(last).toEqual([mara, "connections.approved", "Access to files service approved", null, body]);
    const second = await newRequest(h, requester, slug, "More");
    await cacheGroupsForTest(lead, []);
    const deny = `/api/v1/connections/requests/${second}/deny`;
    expect((await sendEmpty(h, user(lead, ["connections:read"]), "POST", deny)).status).toBe(200);
    last = (await notices(h)).pop()!;
    expect([last[0], last[1], last[2]]).toEqual([mara, "connections.denied", "Access to files service denied"]);
    const own = await newRequest(h, admin, slug, "Mine");
    const before = (await notices(h)).length;
    const denyOwn = `/api/v1/connections/requests/${own}/deny`;
    expect((await sendEmpty(h, admin, "POST", denyOwn)).status).toBe(200);
    expect((await notices(h)).length).toBe(before);
    await close(h);
    await server.stop(true);
    await temp.drop();
  });
});
