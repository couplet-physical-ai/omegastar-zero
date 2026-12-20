//! The public People API against PostgreSQL and a fake Keycloak HTTP server on 127.0.0.1.
//! Tests also read a live Keycloak realm when `OMZ_LIVE_KEYCLOAK_*` is set.
//! Every database test returns early when `OMZ_TEST_DATABASE_URL` is unset.

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import {
  Actor,
  type AppState,
  Config,
  type Db,
  newId,
  type OmzEnv,
  Secret,
  settings,
  type Sql,
  uuidFromU128,
} from "../../core/index.ts";
import { TempDb, testState } from "../../core/testing.ts";
import { Keycloak } from "../identity/index.ts";
import { spec } from "./index.ts";
import * as store from "./store.ts";

const TEST_DEPARTMENT_ID = uuidFromU128(0x100n);
const TEST_TEAM_ROOT_ID = uuidFromU128(0x101n);
const TEST_DEPARTMENT_ROOT_ID = uuidFromU128(0x102n);
const TEST_TEAM_ID = uuidFromU128(0x103n);
const TEST_CREATED_TEAM_ID = uuidFromU128(0x104n);
const TEST_CREATED_DEPARTMENT_ID = uuidFromU128(0x105n);
const TEST_MEMBER_ID = uuidFromU128(0x106n);
const TEST_CREATED_PERSON_ID = uuidFromU128(0x107n);
const TEST_INACTIVE_ID = uuidFromU128(0x108n);
let KC_ADD_MEMBER_CALLS = 0;
let KC_REMOVE_MEMBER_CALLS = 0;
let KC_DELETE_GROUP_CALLS = 0;
let KC_GRANT_ROLE_CALLS = 0;
const KC_DELETED_USERS: string[] = [];
/// The one person the fake identity provider says is an admin.
const TEST_ADMIN_ID = uuidFromU128(0x109n);
let LAST_USER_UPDATE: [string, Record<string, unknown>] | undefined;

type FakeHandler = (params: Record<string, string>, request: Request) => Response | Promise<Response>;
type FakeRoute = [method: string, pattern: string, handler: FakeHandler];

function json(value: unknown, code = 200): Response {
  return Response.json(value, { status: code });
}

function status(code: number, headers?: Record<string, string>): Response {
  return new Response(null, { status: code, headers });
}

/// The fake Keycloak's routes, with axum's `{param}` segments.
const FAKE_ROUTES: FakeRoute[] = [
  ["POST", "/kc/realms/master/protocol/openid-connect/token", () => kcToken()],
  ["GET", "/kc/admin/realms/omz/users/{id}/groups", () => kcUserGroups()],
  ["POST", "/kc/admin/realms/omz/users", () => kcCreateUser()],
  ["GET", "/kc/admin/realms/omz/roles/{name}", (p) => kcRole(p["name"] ?? "")],
  ["GET", "/kc/admin/realms/omz/groups", () => kcGroups()],
  ["GET", "/kc/admin/realms/omz/groups/{parent_id}/children", (p) => kcGroupChildren(p["parent_id"] ?? "")],
  ["POST", "/kc/admin/realms/omz/groups/{parent_id}/children", (p) => kcCreateGroup(p["parent_id"] ?? "")],
  ["DELETE", "/kc/admin/realms/omz/groups/{group_id}", () => kcDeleteGroup()],
  ["GET", "/kc/admin/realms/omz/groups/{group_id}/members", () => kcGroupMembers()],
  ["DELETE", "/kc/admin/realms/omz/users/{user_id}/groups/{group_id}", () => kcRemoveMember()],
  ["PUT", "/kc/admin/realms/omz/users/{user_id}/groups/{group_id}", () => kcAddMember()],
  ["GET", "/kc/admin/realms/omz/users/{id}", (p) => kcGetUser(p["id"] ?? "")],
  ["PUT", "/kc/admin/realms/omz/users/{id}", (p, r) => kcUpdateUser(p["id"] ?? "", r)],
  ["DELETE", "/kc/admin/realms/omz/users/{id}", (p) => kcDeleteUser(p["id"] ?? "")],
  ["GET", "/kc/admin/realms/omz/users/{id}/role-mappings/realm/composite", (p) => kcEffectiveRoles(p["id"] ?? "")],
  ["GET", "/kc/admin/realms/omz/roles/{name}/users", () => kcRoleUsers()],
  ["POST", "/kc/admin/realms/omz/users/{id}/role-mappings/realm", () => kcGrantRoles()],
];

function match(pattern: string, path: string): Record<string, string> | undefined {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return undefined;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i += 1) {
    const segment = want[i] ?? "";
    const value = got[i] ?? "";
    if (segment.startsWith("{") && segment.endsWith("}")) {
      if (value === "") return undefined;
      params[segment.slice(1, -1)] = decodeURIComponent(value);
    } else if (segment !== value) {
      return undefined;
    }
  }
  return params;
}

/// An HTTP server that answers as the axum router of the Rust fake: 404 for an unknown path,
/// 405 for a known path with another method.
class FakeKeycloak {
  private constructor(
    readonly baseUrl: string,
    private readonly server: ReturnType<typeof Bun.serve>,
  ) {}

  static start(): FakeKeycloak {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const path = new URL(request.url).pathname;
        let known = false;
        for (const [method, pattern, handler] of FAKE_ROUTES) {
          const params = match(pattern, path);
          if (params === undefined) continue;
          known = true;
          if (method === request.method) return handler(params, request);
        }
        return status(known ? 405 : 404);
      },
    });
    return new FakeKeycloak(`http://127.0.0.1:${server.port}/kc`, server);
  }

  stop(): void {
    void this.server.stop(true);
  }
}

function kcToken(): Response {
  return json({ access_token: "test-token", expires_in: 3600 });
}

function kcUserGroups(): Response {
  return json([
    { id: TEST_TEAM_ID, name: "Engineering", parentId: TEST_TEAM_ROOT_ID, path: "/teams/engineering" },
  ]);
}

function kcGroups(): Response {
  return json([
    { id: TEST_DEPARTMENT_ROOT_ID, name: "departments", parentId: null, path: "/departments", subGroupCount: 1 },
    { id: TEST_TEAM_ROOT_ID, name: "teams", parentId: null, path: "/teams", subGroupCount: 1 },
  ]);
}

function kcGroupChildren(parentId: string): Response {
  if (parentId === TEST_TEAM_ROOT_ID) {
    return json([
      { id: TEST_TEAM_ID, name: "Engineering", parentId: TEST_TEAM_ROOT_ID, path: "/teams/engineering", subGroupCount: 0 },
      { id: TEST_CREATED_TEAM_ID, name: "Design", parentId: TEST_TEAM_ROOT_ID, path: "/teams/design", subGroupCount: 0 },
    ]);
  }
  return json([
    {
      id: TEST_DEPARTMENT_ID,
      name: "Engineering",
      parentId: TEST_DEPARTMENT_ROOT_ID,
      path: "/departments/engineering",
      subGroupCount: 0,
    },
    {
      id: TEST_CREATED_DEPARTMENT_ID,
      name: "Research",
      parentId: TEST_DEPARTMENT_ROOT_ID,
      path: "/departments/research",
      subGroupCount: 0,
    },
  ]);
}

function kcCreateGroup(parentId: string): Response {
  const id = parentId === TEST_TEAM_ROOT_ID ? TEST_CREATED_TEAM_ID : TEST_CREATED_DEPARTMENT_ID;
  return status(201, { location: `http://keycloak/groups/${id}` });
}

function kcDeleteGroup(): Response {
  KC_DELETE_GROUP_CALLS += 1;
  return status(204);
}

function kcGroupMembers(): Response {
  return json([
    {
      attributes: {},
      email: "alice@example.org",
      enabled: true,
      firstName: "Alice",
      id: TEST_MEMBER_ID,
      lastName: "North",
    },
    {
      attributes: {},
      email: "inactive@example.org",
      enabled: false,
      firstName: "Inactive",
      id: TEST_INACTIVE_ID,
      lastName: "Person",
    },
  ]);
}

function kcAddMember(): Response {
  KC_ADD_MEMBER_CALLS += 1;
  return status(204);
}

function kcRemoveMember(): Response {
  KC_REMOVE_MEMBER_CALLS += 1;
  return status(204);
}

function kcRole(name: string): Response {
  return json({ id: `${name}-id`, name });
}

function kcGrantRoles(): Response {
  KC_GRANT_ROLE_CALLS += 1;
  return status(204);
}

function kcCreateUser(): Response {
  return status(201, { location: `http://keycloak/users/${TEST_CREATED_PERSON_ID}` });
}

function kcGetUser(id: string): Response {
  return json({
    attributes: { photo_version: ["1"], title: ["Engineer"] },
    email: "person@example.org",
    enabled: true,
    firstName: "Morgan",
    id,
    lastName: "South",
  });
}

function kcDeleteUser(id: string): Response {
  KC_DELETED_USERS.push(id);
  return status(204);
}

function kcEffectiveRoles(id: string): Response {
  const roles: unknown[] = [{ id: "member-id", name: "member" }];
  if (id === TEST_ADMIN_ID) roles.push({ id: "admin-id", name: "admin" });
  return json(roles);
}

function kcRoleUsers(): Response {
  return json([{ email: "admin@example.org", enabled: true, id: TEST_ADMIN_ID }]);
}

/// axum's `Json<Value>`: 415 without a JSON content type, else the body.
async function kcUpdateUser(id: string, request: Request): Promise<Response> {
  if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) return status(415);
  LAST_USER_UPDATE = [id, (await request.json()) as Record<string, unknown>];
  return status(204);
}

/// `TestDb`: a database of its own, migrated by the state that attaches it.
interface TestDb {
  temp: TempDb;
  db: Db;
}

async function testDb(): Promise<TestDb | null> {
  const temp = await TempDb.create();
  if (temp === null) return null;
  return { temp, db: await temp.connect() };
}

async function close(database: TestDb): Promise<void> {
  await database.db.close();
  await database.temp.drop();
}

async function insertPerson(db: Db, id: string, name: string, managerId: string | undefined): Promise<void> {
  await db.sql.begin(async (tx) => {
    await store.insert(tx, {
      id,
      email: `${name}@example.org`,
      name,
      title: "Engineer",
      departmentId: undefined,
      managerId,
      joined: true,
    });
  });
}

async function assignDepartment(db: Db, personId: string): Promise<void> {
  await db.sql.unsafe("INSERT INTO omz.people_departments (id, name) VALUES ($1, 'Engineering')", [
    TEST_DEPARTMENT_ID,
  ]);
  await db.sql.unsafe("UPDATE omz.people SET department_id = $2 WHERE id = $1", [personId, TEST_DEPARTMENT_ID]);
}

type Router = Hono<OmzEnv>;

async function testApp(database: TestDb, fake: FakeKeycloak): Promise<[AppState, Router]> {
  const config = Config.default();
  config.keycloak = {
    url: fake.baseUrl,
    adminUser: "test-admin",
    adminPassword: new Secret("test-password"),
  };
  const state = testState([spec()], { config });
  await state.attachDb(database.db);
  return [state, spec().routes(state)];
}

function adminActor(): Actor {
  return Actor.user({ id: newId(), email: "admin@example.org", roles: ["admin"] });
}

function personActor(id: string): Actor {
  return Actor.user({ id, email: "morgan@example.org", roles: [] });
}

interface ApiRequest {
  method: string;
  path: string;
  contentType?: string;
  ifNoneMatch?: string;
  body?: string;
}

/// The router with `actor` in the request, as the Rust test put it in the request extensions.
async function send(router: Router, actor: Actor, request: ApiRequest): Promise<Response> {
  const app = new Hono<OmzEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", actor);
    await next();
  });
  app.route("/", router);
  const headers = new Headers();
  if (request.contentType !== undefined) headers.set("content-type", request.contentType);
  if (request.ifNoneMatch !== undefined) headers.set("if-none-match", request.ifNoneMatch);
  return app.request(request.path, { method: request.method, headers, body: request.body ?? null });
}

function sendJson(router: Router, actor: Actor, method: string, path: string, payload: unknown): Promise<Response> {
  return send(router, actor, { method, path, contentType: "application/json", body: JSON.stringify(payload) });
}

function patchPerson(router: Router, actor: Actor, id: string, payload: unknown): Promise<Response> {
  return sendJson(router, actor, "PATCH", `/api/v1/people/${id}`, payload);
}

function get(router: Router, actor: Actor, path: string): Promise<Response> {
  return send(router, actor, { method: "GET", path });
}

function getWithEtag(router: Router, actor: Actor, path: string, etag: string): Promise<Response> {
  return send(router, actor, { method: "GET", path, ifNoneMatch: etag });
}

function postPhoto(router: Router, actor: Actor, path: string, boundary: string, body: string): Promise<Response> {
  return send(router, actor, {
    method: "POST",
    path,
    contentType: `multipart/form-data; boundary=${boundary}`,
    body,
  });
}

// biome-ignore lint/suspicious/noExplicitAny: test JSON is walked as serde_json::Value is.
type Value = any;

async function jsonBody(response: Response): Promise<Value> {
  return JSON.parse(await response.text());
}

async function countOf(sql: Sql, text: string, params: unknown[] = []): Promise<number> {
  const rows = await sql.unsafe(text, params as never[]);
  return Number(Object.values(rows[0] ?? {})[0]);
}

async function checkSearchPaging(router: Router, actor: Actor, aliceId: string, alinaId: string): Promise<void> {
  const firstResponse = await get(router, actor, "/api/v1/people?q=ali&limit=1");
  expect(firstResponse.status).toBe(200);
  const first = await jsonBody(firstResponse);
  expect(first.items[0].id).toBe(aliceId);
  const cursor = first.next_cursor as string;
  expect(typeof cursor).toBe("string");
  const second = await jsonBody(await get(router, actor, `/api/v1/people?q=ali&limit=1&cursor=${cursor}`));
  expect(second.items[0].id).toBe(alinaId);
  expect(second.next_cursor).toBeNull();
}

async function checkDirectReports(router: Router, actor: Actor, managerId: string, reportId: string): Promise<void> {
  const reports = await jsonBody(await get(router, actor, `/api/v1/people/${managerId}/reports`));
  expect(reports.next_cursor).toBeNull();
  expect((reports.items as Value[]).some((report) => report.id === reportId)).toBe(true);
}

async function checkGroupListing(router: Router, actor: Actor, aliceId: string): Promise<void> {
  await checkGroupCategories(router, actor);
  await checkTeamMembers(router, actor, aliceId);
  await checkTeamFilteredPeople(router, actor, aliceId);
}

async function checkGroupCategories(router: Router, actor: Actor): Promise<void> {
  const teamsPage = await jsonBody(await get(router, actor, "/api/v1/people/teams"));
  expect(teamsPage.next_cursor).toBeNull();
  const teams = teamsPage.items as Value[];
  expect(teams.length).toBe(2);
  expect(teams.some((team) => team.id === TEST_TEAM_ID && team.name === "Engineering")).toBe(true);
  expect(teams.every((team) => team.id !== TEST_DEPARTMENT_ID)).toBe(true);
  const departmentsPage = await jsonBody(await get(router, actor, "/api/v1/people/departments"));
  expect(departmentsPage.next_cursor).toBeNull();
  const departments = departmentsPage.items as Value[];
  expect(departments.length).toBe(2);
  expect(departments.some((d) => d.id === TEST_DEPARTMENT_ID && d.name === "Engineering")).toBe(true);
  expect(departments.every((d) => d.id !== TEST_TEAM_ID)).toBe(true);
}

async function checkTeamMembers(router: Router, actor: Actor, aliceId: string): Promise<void> {
  const members = await jsonBody(await get(router, actor, `/api/v1/people/teams/${TEST_TEAM_ID}/members`));
  expect(members.items.length).toBe(1);
  expect(members.items[0].id).toBe(aliceId);
  expect(members.next_cursor).toBeNull();
}

async function checkTeamFilteredPeople(router: Router, actor: Actor, aliceId: string): Promise<void> {
  const people = await jsonBody(await get(router, actor, `/api/v1/people?team_id=${TEST_TEAM_ID}&active=true`));
  expect(people.items.length).toBe(1);
  expect(people.items[0].id).toBe(aliceId);
  expect(people.items[0].team_ids[0]).toBe(TEST_TEAM_ID);
}

async function checkTeamCrud(router: Router, actor: Actor, aliceId: string, morganId: string): Promise<void> {
  await checkTeamMemberChanges(router, actor, morganId);
  await checkTeamValidation(router, actor);
  await checkTeamCreate(router, actor, aliceId);
  await checkTeamUpdate(router, actor, aliceId);
  await checkTeamDelete(router, actor);
}

async function checkTeamMemberChanges(router: Router, actor: Actor, personId: string): Promise<void> {
  const path = `/api/v1/people/teams/${TEST_TEAM_ID}/members/${personId}`;
  expect((await sendJson(router, actor, "PUT", path, {})).status).toBe(204);
  expect(KC_ADD_MEMBER_CALLS).toBe(1);
  expect((await sendJson(router, actor, "DELETE", path, {})).status).toBe(204);
  expect(KC_REMOVE_MEMBER_CALLS).toBe(1);
}

async function checkTeamValidation(router: Router, actor: Actor): Promise<void> {
  const invalidLead = newId();
  const leadResponse = await sendJson(router, actor, "POST", "/api/v1/people/teams", {
    name: "Invalid",
    lead_id: invalidLead,
  });
  expect(leadResponse.status).toBe(400);
  expect((await jsonBody(leadResponse)).error.fields).toEqual({ lead_id: "This person does not exist" });
  const response = await sendJson(router, actor, "POST", "/api/v1/people/teams", {
    name: "Invalid",
    description: "d".repeat(2001),
  });
  expect(response.status).toBe(400);
}

async function checkTeamCreate(router: Router, actor: Actor, aliceId: string): Promise<void> {
  const created = await jsonBody(
    await sendJson(router, actor, "POST", "/api/v1/people/teams", {
      name: "Design",
      description: "Product design",
      lead_id: aliceId,
    }),
  );
  expect(created.id).toBe(TEST_CREATED_TEAM_ID);
  expect(created.description).toBe("Product design");
  const listed = await jsonBody(await get(router, actor, "/api/v1/people/teams"));
  const group = findGroupJson(listed, TEST_CREATED_TEAM_ID);
  expect(group.description).toBe("Product design");
  expect(group.lead_id).toBe(aliceId);
}

async function checkTeamUpdate(router: Router, actor: Actor, aliceId: string): Promise<void> {
  const updated = await jsonBody(
    await sendJson(router, actor, "PATCH", `/api/v1/people/teams/${TEST_TEAM_ID}`, {
      description: "Engineering team",
      lead_id: aliceId,
    }),
  );
  expect(updated.description).toBe("Engineering team");
  const listed = await jsonBody(await get(router, actor, "/api/v1/people/teams"));
  const group = findGroupJson(listed, TEST_TEAM_ID);
  expect(group.description).toBe("Engineering team");
  expect(group.lead_id).toBe(aliceId);
}

async function checkTeamDelete(router: Router, actor: Actor): Promise<void> {
  const path = `/api/v1/people/teams/${TEST_CREATED_TEAM_ID}`;
  expect((await sendJson(router, actor, "DELETE", path, {})).status).toBe(204);
  expect(KC_DELETE_GROUP_CALLS).toBe(1);
  const listed = await jsonBody(await get(router, actor, "/api/v1/people/teams"));
  expect(findGroupJson(listed, TEST_CREATED_TEAM_ID).description).toBeNull();
}

function findGroupJson(groups: Value, id: string): Value {
  const found = (groups.items as Value[]).find((group) => group.id === id);
  expect(found).toBeDefined();
  return found;
}

async function checkDepartmentCrud(router: Router, actor: Actor, aliceId: string): Promise<void> {
  await checkDepartmentCreate(router, actor);
  await checkDepartmentUpdate(router, actor, aliceId);
  await checkDepartmentDelete(router, actor);
}

async function checkDepartmentCreate(router: Router, actor: Actor): Promise<void> {
  const created = await jsonBody(
    await sendJson(router, actor, "POST", "/api/v1/people/departments", {
      name: "Research",
      description: "Applied research",
    }),
  );
  expect(created.id).toBe(TEST_CREATED_DEPARTMENT_ID);
  const listed = await jsonBody(await get(router, actor, "/api/v1/people/departments"));
  expect(findGroupJson(listed, TEST_CREATED_DEPARTMENT_ID).description).toBe("Applied research");
}

async function checkDepartmentUpdate(router: Router, actor: Actor, aliceId: string): Promise<void> {
  const updated = await jsonBody(
    await sendJson(router, actor, "PATCH", `/api/v1/people/departments/${TEST_DEPARTMENT_ID}`, {
      description: "Engineering department",
      lead_id: aliceId,
    }),
  );
  expect(updated.description).toBe("Engineering department");
  const listed = await jsonBody(await get(router, actor, "/api/v1/people/departments"));
  const group = findGroupJson(listed, TEST_DEPARTMENT_ID);
  expect(group.description).toBe("Engineering department");
  expect(group.lead_id).toBe(aliceId);
}

async function checkDepartmentDelete(router: Router, actor: Actor): Promise<void> {
  const path = `/api/v1/people/departments/${TEST_CREATED_DEPARTMENT_ID}`;
  expect((await sendJson(router, actor, "DELETE", path, {})).status).toBe(204);
  expect(KC_DELETE_GROUP_CALLS).toBe(2);
  const listed = await jsonBody(await get(router, actor, "/api/v1/people/departments"));
  expect(findGroupJson(listed, TEST_CREATED_DEPARTMENT_ID).description).toBeNull();
}

async function checkGroupCrud(
  state: AppState,
  router: Router,
  actor: Actor,
  aliceId: string,
  morganId: string,
): Promise<void> {
  await checkTeamCrud(router, actor, aliceId, morganId);
  await checkDepartmentCrud(router, actor, aliceId);
  const audited = await countOf(
    state.db().sql,
    "SELECT count(*) FROM omz.audit_log WHERE action IN ('people.team_create', 'people.department_create')",
  );
  expect(audited).toBe(2);
}

async function checkInvalidProvisioningInputs(router: Router, actor: Actor): Promise<void> {
  const missingTeam = uuidFromU128(0x999n);
  const cases: [unknown, string, unknown][] = [
    [
      { name: "No Team", email: "no-team@example.org", team_ids: [missingTeam] },
      "unknown_team",
      { team_ids: "This team does not exist" },
    ],
    [
      { name: "Wrong Department", email: "wrong-department@example.org", department: "Design" },
      "unknown_department",
      { department: "This department does not exist" },
    ],
    [
      {
        name: "Unknown Department",
        email: "unknown-department@example.org",
        department: "Engineering",
        department_id: uuidFromU128(0x998n),
      },
      "unknown_department",
      { department_id: "This department does not exist" },
    ],
    // A blank department is no department: the request gets as far as the missing team.
    [
      { name: "No Department", email: "no-department@example.org", department: "", team_ids: [missingTeam] },
      "unknown_team",
      { team_ids: "This team does not exist" },
    ],
    [
      { name: "No Manager", email: "no-manager@example.org", manager_id: uuidFromU128(0x997n) },
      "unknown_manager",
      { manager_id: "This person does not exist" },
    ],
  ];
  for (const [body, code, fields] of cases) {
    const response = await sendJson(router, actor, "POST", "/api/v1/people", body);
    expect(response.status, code).toBe(400);
    const error = await jsonBody(response);
    expect(error.error.code).toBe(code);
    expect(error.error.fields).toEqual(fields);
  }
}

async function checkPersonCreation(state: AppState, router: Router, actor: Actor, managerId: string): Promise<void> {
  const response = await sendJson(router, actor, "POST", "/api/v1/people", {
    name: "Taylor Example",
    email: "Taylor@example.org",
    password: "temporary-password",
    roles: ["guest"],
    department: "Engineering",
    team_ids: [TEST_TEAM_ID],
    manager_id: managerId,
  });
  expect(response.status).toBe(201);
  const created = await jsonBody(response);
  expect(KC_GRANT_ROLE_CALLS).toBe(1);
  checkCreatedPersonResponse(created, managerId);
  await checkCreatedPersonStorage(state);
}

function checkCreatedPersonResponse(created: Value, managerId: string): void {
  expect(created.id).toBe(TEST_CREATED_PERSON_ID);
  expect(created.email).toBe("taylor@example.org");
  expect(created.department_id).toBe(TEST_DEPARTMENT_ID);
  expect(created.manager_id).toBe(managerId);
  expect(created.team_ids[0]).toBe(TEST_TEAM_ID);
  expect(created.provisioning_status).toBe("provisioning");
}

async function checkCreatedPersonStorage(state: AppState): Promise<void> {
  const stored = await store.findPerson(state.db().sql, TEST_CREATED_PERSON_ID);
  expect(stored.active).toBe(true);
  expect(stored.provisioning_status).toBe("provisioning");
  const createdEvents = await countOf(
    state.db().sql,
    "SELECT count(*) FROM omz.audit_log WHERE action = 'people.create'",
  );
  expect(createdEvents).toBe(1);
}

async function checkManagerValidation(db: Db, router: Router, actor: Actor, personId: string): Promise<void> {
  expect((await patchPerson(router, actor, personId, { manager_id: personId })).status).toBe(400);
  const inactiveId = TEST_INACTIVE_ID;
  await insertPerson(db, inactiveId, "Inactive Manager", undefined);
  await db.sql.unsafe("UPDATE omz.people SET active = false WHERE id = $1", [inactiveId]);
  const response = await patchPerson(router, actor, personId, { manager_id: inactiveId });
  expect(response.status).toBe(400);
  const error = await jsonBody(response);
  expect(error.error.code).toBe("inactive_manager");
  expect(error.error.fields).toEqual({ manager_id: "Choose an active person as manager" });
}

async function checkNullableManagerPatch(
  router: Router,
  actor: Actor,
  personId: string,
  managerId: string,
): Promise<void> {
  let response = await patchPerson(router, actor, personId, { phone: "555-0100" });
  expect(response.status).toBe(200);
  let person = await jsonBody(response);
  expect(person.manager_id).toBe(managerId);

  response = await patchPerson(router, actor, personId, { manager_id: null });
  expect(response.status).toBe(200);
  person = await jsonBody(response);
  expect(person.manager_id).toBeNull();
}

async function checkSelfProfilePatch(router: Router, personId: string): Promise<void> {
  const actor = personActor(personId);
  const response = await patchPerson(router, actor, personId, {
    name: "Morgan Revised",
    title: "Staff Engineer",
    pronouns: "they/them",
    timezone: "UTC",
    status_text: "In the lab",
    status_emoji: ":gear:",
  });
  expect(response.status).toBe(200);
  const person = await jsonBody(response);
  expect(person.name).toBe("Morgan Revised");
  expect(person.title).toBe("Staff Engineer");
  expect(person.pronouns).toBe("they/them");
  expect(person.timezone).toBe("UTC");
  expect(person.status_text).toBe("In the lab");
  expect(person.status_emoji).toBe(":gear:");
  expect(LAST_USER_UPDATE).toBeDefined();
  const [updatedId, keycloakUpdate] = LAST_USER_UPDATE as [string, Value];
  expect(updatedId).toBe(personId);
  expect(keycloakUpdate.firstName).toBe("Morgan");
  expect(keycloakUpdate.lastName).toBe("Revised");
  expect((await patchPerson(router, actor, personId, { department_id: null })).status).toBe(403);
}

async function checkDeactivation(state: AppState, router: Router, actor: Actor, personId: string): Promise<void> {
  const path = `/api/v1/people/${personId}/deactivate`;
  expect((await sendJson(router, actor, "POST", path, {})).status).toBe(204);
  const person = await store.findPerson(state.db().sql, personId);
  expect(person.active).toBe(false);
  const events = await countOf(state.db().sql, "SELECT count(*) FROM omz.audit_log WHERE action = 'people.deactivate'");
  expect(events).toBe(1);
}

async function checkNullableDepartmentPatch(router: Router, actor: Actor, personId: string): Promise<void> {
  let response = await patchPerson(router, actor, personId, { phone: "555-0101" });
  expect(response.status).toBe(200);
  let person = await jsonBody(response);
  expect(person.department_id).toBe(TEST_DEPARTMENT_ID);

  const removeCalls = KC_REMOVE_MEMBER_CALLS;
  response = await patchPerson(router, actor, personId, { department_id: null });
  expect(response.status).toBe(200);
  person = await jsonBody(response);
  expect(person.department_id).toBeNull();
  expect(KC_REMOVE_MEMBER_CALLS).toBe(removeCalls + 1);
}

async function checkOrgChart(router: Router, actor: Actor, aliceId: string, alinaId: string): Promise<void> {
  const chart = await jsonBody(await get(router, actor, "/api/v1/people/org-chart"));
  expect(chart.next_cursor).toBeNull();
  const roots = chart.items as Value[];
  const alice = roots.find((node) => node.person.id === aliceId);
  expect(alice).toBeDefined();
  expect((alice.reports as Value[]).some((report) => report.person.id === alinaId)).toBe(true);
}

async function initialsEtag(router: Router, actor: Actor, id: string): Promise<string> {
  const response = await get(router, actor, `/api/v1/people/${id}/photo`);
  expect(response.status).toBe(200);
  const etag = response.headers.get("etag");
  expect(etag).not.toBeNull();
  expect(await response.text()).toContain("MS");
  return etag as string;
}

const PHOTO_BOUNDARY = "people-photo-boundary";
const PHOTO_PAYLOAD =
  `--${PHOTO_BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="photo.png"\r\n` +
  `Content-Type: image/png\r\n\r\nimagebytes\r\n--${PHOTO_BOUNDARY}--\r\n`;

async function uploadPhoto(router: Router, actor: Actor, id: string): Promise<Value> {
  const response = await postPhoto(router, actor, `/api/v1/people/${id}/photo`, PHOTO_BOUNDARY, PHOTO_PAYLOAD);
  expect(response.status).toBe(200);
  const uploaded = await jsonBody(response);
  expect(LAST_USER_UPDATE).toBeDefined();
  const [updatedId, keycloakUpdate] = LAST_USER_UPDATE as [string, Value];
  LAST_USER_UPDATE = undefined;
  expect(updatedId).toBe(id);
  expect(keycloakUpdate.attributes.photo_version).toEqual([String(uploaded.version)]);
  expect(keycloakUpdate.attributes.title).toEqual(["Engineer"]);
  return uploaded;
}

async function deletePhoto(state: AppState, router: Router, actor: Actor, id: string): Promise<void> {
  const path = `/api/v1/people/${id}/photo`;
  const response = await sendJson(router, actor, "DELETE", path, {});
  expect(response.status).toBe(204);
  expect(LAST_USER_UPDATE).toBeDefined();
  const [updatedId, keycloakUpdate] = LAST_USER_UPDATE as [string, Value];
  LAST_USER_UPDATE = undefined;
  expect(updatedId).toBe(id);
  expect(keycloakUpdate.attributes).toEqual({ title: ["Engineer"] });
  const initials = await get(router, adminActor(), path);
  expect(initials.headers.get("content-type")).toBe("image/svg+xml");
  const count = await countOf(state.db().sql, "SELECT count(*) FROM omz.audit_log WHERE action = 'people.photo_delete'");
  expect(count).toBe(1);
}

async function checkPhotoDeniedForAnotherPerson(router: Router, actorId: string, personId: string): Promise<void> {
  const response = await postPhoto(
    router,
    personActor(actorId),
    `/api/v1/people/${personId}/photo`,
    PHOTO_BOUNDARY,
    PHOTO_PAYLOAD,
  );
  expect(response.status).toBe(403);
}

async function storedPhotoEtag(router: Router, actor: Actor, id: string): Promise<string> {
  const response = await get(router, actor, `/api/v1/people/${id}/photo`);
  expect(response.headers.get("content-type")).toBe("image/png");
  const etag = response.headers.get("etag");
  expect(etag).not.toBeNull();
  expect(Buffer.from(await response.arrayBuffer()).toString("latin1")).toBe("imagebytes");
  return etag as string;
}

async function checkCachedPhoto(router: Router, actor: Actor, id: string, etag: string): Promise<void> {
  const response = await getWithEtag(router, actor, `/api/v1/people/${id}/photo`, etag);
  expect(response.status).toBe(304);
}

async function checkPhotoAudit(state: AppState): Promise<void> {
  const count = await countOf(state.db().sql, "SELECT count(*) FROM omz.audit_log WHERE action = 'people.photo_upload'");
  expect(count).toBe(2);
}

async function deleteStatus(router: Router, actor: Actor, who: string): Promise<[number, Value]> {
  const response = await send(router, actor, { method: "DELETE", path: `/api/v1/people/${who}` });
  const text = await response.text();
  let value: Value = null;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  return [response.status, value];
}

describe("pg_tests", () => {
  test("public_api_search_paging_org_chart_and_photo_use_postgres_and_keycloak", async () => {
    const database = await testDb();
    if (database === null) return;
    const fake = FakeKeycloak.start();
    try {
      const [state, router] = await testApp(database, fake);
      const actor = adminActor();
      const aliceId = TEST_MEMBER_ID;
      const alinaId = newId();
      const morganId = newId();
      await insertPerson(database.db, aliceId, "Alice North", undefined);
      await insertPerson(database.db, alinaId, "Alina West", aliceId);
      await insertPerson(database.db, morganId, "Morgan South", undefined);
      await assignDepartment(database.db, morganId);
      await checkManagerValidation(database.db, router, actor, alinaId);

      await checkSearchPaging(router, actor, aliceId, alinaId);
      await checkGroupListing(router, actor, aliceId);
      await checkGroupCrud(state, router, actor, aliceId, morganId);
      await checkInvalidProvisioningInputs(router, actor);
      await checkPersonCreation(state, router, actor, aliceId);

      await checkOrgChart(router, actor, aliceId, alinaId);
      await checkDirectReports(router, actor, aliceId, alinaId);
      await checkNullableManagerPatch(router, actor, alinaId, aliceId);
      await checkNullableDepartmentPatch(router, actor, morganId);

      const initials = await initialsEtag(router, actor, morganId);
      await checkPhotoDeniedForAnotherPerson(router, aliceId, morganId);
      const selfActor = personActor(morganId);
      expect((await uploadPhoto(router, selfActor, morganId)).version).toBe(1);
      expect((await uploadPhoto(router, actor, morganId)).version).toBe(2);
      const stored = await storedPhotoEtag(router, actor, morganId);
      expect(stored).not.toBe(initials);
      await checkCachedPhoto(router, actor, morganId, stored);
      await checkPhotoAudit(state);
      await deletePhoto(state, router, selfActor, morganId);
      await checkSelfProfilePatch(router, morganId);
      await checkDeactivation(state, router, actor, morganId);
    } finally {
      fake.stop();
      await close(database);
    }
  }, 120_000);

  test("delete_refuses_self_and_the_last_admin_and_removes_what_is_theirs", async () => {
    const database = await testDb();
    if (database === null) return;
    const fake = FakeKeycloak.start();
    try {
      const [state, router] = await testApp(database, fake);
      const pool = state.db().sql;
      const leaver = newId();
      const report = newId();
      await insertPerson(database.db, TEST_ADMIN_ID, "Ada Admin", undefined);
      await insertPerson(database.db, leaver, "Lee Leaver", undefined);
      await insertPerson(database.db, report, "Rae Report", leaver);
      await assignDepartment(database.db, leaver);
      await pool.unsafe("UPDATE omz.people_departments SET lead_id = $1", [leaver]);
      await pool.unsafe("INSERT INTO omz.people_teams (id, name, lead_id) VALUES ($1, 'Ops', $2)", [
        TEST_CREATED_TEAM_ID,
        leaver,
      ]);
      await pool.unsafe("INSERT INTO omz.people_emails (email, person_id) VALUES ('lee.second@example.org', $1)", [
        leaver,
      ]);
      await pool.unsafe(
        "INSERT INTO omz.people_invites (id, person_id, token_hash, expires_at) " +
          "VALUES ($1, $2, '\\x01', now() + interval '1 day')",
        [newId(), leaver],
      );
      await pool.unsafe(
        "UPDATE omz.people SET photo = '\\x02', photo_content_type = 'image/png' WHERE id = $1",
        [leaver],
      );

      const member = personActor(leaver);
      expect((await deleteStatus(router, member, leaver))[0]).toBe(403);
      const own = Actor.user({ id: leaver, email: "lee@example.org", roles: ["admin"] });
      let [code, answer] = await deleteStatus(router, own, leaver);
      expect(code, JSON.stringify(answer)).toBe(409);
      expect(answer.error.code).toBe("self");

      const actor = adminActor();
      [code, answer] = await deleteStatus(router, actor, TEST_ADMIN_ID);
      expect(code, JSON.stringify(answer)).toBe(409);
      expect(answer.error.code).toBe("last_admin");
      expect(await countOf(pool, "SELECT count(*) FROM omz.people WHERE id = $1", [TEST_ADMIN_ID])).toBe(1);
      const unknown = newId();
      expect((await deleteStatus(router, actor, unknown))[0]).toBe(404);

      [code, answer] = await deleteStatus(router, actor, "LEE.SECOND@example.org");
      expect(code, JSON.stringify(answer)).toBe(204);
      expect(KC_DELETED_USERS).toContain(leaver);
      expect(KC_DELETED_USERS).not.toContain(TEST_ADMIN_ID);
      for (const sql of [
        "SELECT count(*) FROM omz.people WHERE id = $1",
        "SELECT count(*) FROM omz.people_emails WHERE person_id = $1",
        "SELECT count(*) FROM omz.people_invites WHERE person_id = $1",
        "SELECT count(*) FROM omz.people WHERE manager_id = $1",
        "SELECT count(*) FROM omz.people_teams WHERE lead_id = $1",
        "SELECT count(*) FROM omz.people_departments WHERE lead_id = $1",
      ]) {
        expect(await countOf(pool, sql, [leaver]), sql).toBe(0);
      }
      expect(await countOf(pool, "SELECT count(*) FROM omz.people WHERE id = $1", [report])).toBe(1);
      const rows = await pool.unsafe(
        "SELECT action, target, data FROM omz.audit_log WHERE action LIKE 'people.delete%'",
      );
      expect(rows.length).toBe(1);
      expect([rows[0]?.["action"], rows[0]?.["target"]]).toEqual(["people.delete", `person:${leaver}`]);
      // serde_json's `Value::Null` is JSON `null`, not SQL NULL (sqlx would fail to decode a SQL NULL).
      expect(rows[0]?.["data"]).toBeNull();
      const [kind] = await pool.unsafe(
        "SELECT jsonb_typeof(data::jsonb) AS kind FROM omz.audit_log WHERE action LIKE 'people.delete%'",
      );
      expect(kind?.["kind"]).toBe("null");
      expect((await deleteStatus(router, actor, leaver))[0]).toBe(404);

      await insertPerson(database.db, leaver, "Lee Again", undefined);
      await pool.unsafe("UPDATE omz.people SET active = false WHERE id = $1", [TEST_ADMIN_ID]);
      [code, answer] = await deleteStatus(router, actor, TEST_ADMIN_ID);
      expect(code, `inactive admins can go: ${JSON.stringify(answer)}`).toBe(204);
    } finally {
      fake.stop();
      await close(database);
    }
  }, 120_000);

  test("live_keycloak_dev_realm_is_readable_when_configured", async () => {
    const url = process.env["OMZ_LIVE_KEYCLOAK_URL"];
    const user = process.env["OMZ_LIVE_KEYCLOAK_ADMIN_USER"];
    const password = process.env["OMZ_LIVE_KEYCLOAK_ADMIN_PASSWORD"];
    if (url === undefined || user === undefined || password === undefined) {
      process.stderr.write("skipped: OMZ_LIVE_KEYCLOAK_* is not set\n");
      return;
    }
    const database = await testDb();
    if (database === null) return;
    try {
      const config = Config.default();
      config.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
      const state = testState([spec()], { config });
      await state.attachDb(database.db);
      await settings.set(state.db().sql, "access.realm", "dev-people-srv");
      const keycloak = await Keycloak.new(state);
      const users = await keycloak.listUsers(undefined, 0, 1);
      expect(users.length).toBeLessThanOrEqual(1);
    } finally {
      await close(database);
    }
  }, 120_000);
});
