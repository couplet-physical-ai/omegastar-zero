// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL` (such as `http://127.0.0.1:8180/kc`),
// `OMZ_TEST_KEYCLOAK_ADMIN_USER`, `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set.
// It recreates the realm `dev-identity` and deletes it at the end.
// With `OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS` set, the realm name ends in the process id,
// so parallel runs do not share a realm.

import { expect, test } from "bun:test";
import type { Hono } from "hono";

import { type AppState, Config, OmzError, type OmzEnv, Secret, settings } from "../../core/index.ts";
import { GOOGLE_SETTING } from "./bootstrap.ts";
import { bootstrap, configureGoogle, type GoogleSso, reconfigure, setPublicUrl, spec } from "./index.ts";
import {
  Enabled,
  Keycloak,
  type NewUser,
  PasswordKind,
  REALM_SETTING,
  SECRET_SETTING,
  type UserPatch,
} from "./kc.ts";
import { app, at, call, people, rejection, stateWith, TempDb, type Value } from "./testing.ts";

function realm(): string {
  return process.env["OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS"] !== undefined
    ? `dev-identity-${process.pid}`
    : "dev-identity";
}

const PUBLIC = "https://work.example.com";
const PASSWORD = "correct horse battery staple";

type App = Hono<OmzEnv>;

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
}

async function dropRealm(state: AppState): Promise<void> {
  const kc = await Keycloak.master(state, realm());
  try {
    await kc.send(kc.request("DELETE", kc.url([])), "realm");
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return;
    throw new Error(`cannot delete realm ${realm()}: ${String(error)}`, { cause: error });
  }
}

function names(reps: Value[], key = "name"): string[] {
  return reps.flatMap((r) => (typeof at(r, key) === "string" ? [at(r, key) as string] : []));
}

test("bootstrap_sign_in_and_access_api_against_keycloak", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  const sql = state.db().sql;
  await settings.set(sql, REALM_SETTING, realm());
  await dropRealm(state);

  await bootstrap(state);
  const secret = (await settings.get<string>(sql, SECRET_SETTING)) as string;
  expect(typeof secret).toBe("string");
  await setPublicUrl(state, `${PUBLIC}/`);
  await addStrayComposite(state);
  await bootstrap(state);
  const again = await settings.get<string>(sql, SECRET_SETTING);
  // Bootstrap keeps the client secret.
  expect(again).toBe(secret);
  await setPublicUrl(state, `${PUBLIC}/`);
  const kc = await Keycloak.new(state);
  expect(String(kc)).toBe(
    `Keycloak { base: ${JSON.stringify(process.env["OMZ_TEST_KEYCLOAK_URL"])}, realm: ${JSON.stringify(realm())}, .. }`,
  );
  await checkRealm(kc);

  const routes = app(state);
  await checkClientAndProfile(kc);
  const ada = await users(kc);
  await updateUser(kc, ada);
  const cookie = await userLogin(routes, ada);
  await passwordAndEnabled(kc, routes, ada);
  const admin = await adminSession(kc, routes);
  await rolesAndCustomRole(routes, admin);
  await userRoleChanges(kc, routes, admin, [ada, cookie]);
  await updateCustomRole(routes, admin, cookie);
  await deleteCustomRole(kc, routes, admin, ada);
  await keyOnAccessApi(routes, admin, ada);
  const group = await createdGroup(kc, routes, admin);
  await groupMembers(kc, routes, admin, ada, group);
  await groupRoles(routes, admin, [ada, cookie], group[1]);
  await deleteGroup(routes, admin, group[1]);
  await google(state, kc, routes);
  await googleStateComesFromKeycloak(state, routes);
  await audited(state);

  await dropRealm(state);
  await state.db().close();
  await db.drop();
}, 600_000);

/// A composite bootstrap does not plan, which the next bootstrap must remove.
async function addStrayComposite(state: AppState): Promise<void> {
  const kc = await Keycloak.master(state, realm());
  const reps = await kc.roleReps(["access:read"]);
  const url = kc.url(["roles", "member", "composites"]);
  await kc.send(kc.request("POST", url).json(reps), "role");
}

async function checkRealm(kc: Keycloak): Promise<void> {
  const rep = await kc.getJson<Value>(kc.url([]), "realm");
  expect(at(rep, "attributes", "frontendUrl")).toBe(`${PUBLIC}/kc`);
  const url = kc.url(["roles"]);
  url.searchParams.append("max", "1000");
  const roles = await kc.getJson<Value[]>(url, "role");
  const listed = names(roles);
  for (const name of ["admin", "member", "guest", "access:admin", "people:read", "people:write"]) {
    expect([name, listed.includes(name)]).toEqual([name, true]);
  }
  const member = await kc.getJson<Value[]>(kc.url(["roles", "member", "composites"]), "role");
  expect(names(member).toSorted()).toEqual(["people:read"]);
  const defaultRole = `default-roles-${realm()}`;
  const defaults = await kc.getJson<Value[]>(kc.url(["roles", defaultRole, "composites"]), "role");
  expect(names(defaults).toSorted()).toEqual([
    "manage-account",
    "member",
    "offline_access",
    "uma_authorization",
    "view-profile",
  ]);
}

async function checkClientAndProfile(kc: Keycloak): Promise<void> {
  const clients = await kc.getJson<Value[]>(kc.url(["clients"]), "client");
  const ours = clients.find((c) => at(c, "clientId") === "omz-server");
  expect(ours).toBeDefined();
  expect(at(ours, "rootUrl")).toBe(PUBLIC);
  expect((at(ours, "redirectUris") as Value[]).length).toBe(2);
  const id = at(ours, "id") as string;
  const optional = await kc.getJson<Value[]>(kc.url(["clients", id, "optional-client-scopes"]), "client");
  expect(names(optional).toSorted()).toEqual(["kc-admin-api", "offline_access"]);
  const profile = await kc.getJson<Value>(kc.url(["users", "profile"]), "user profile");
  expect(at(profile, "unmanagedAttributePolicy")).toBe("ENABLED");
  const attributes = at(profile, "attributes") as Value[];
  const count = (name: string): number => attributes.filter((a) => at(a, "name") === name).length;
  expect([count("photo_version"), count("pronouns"), count("title")]).toEqual([1, 1, 1]);
  const groups = await kc.listGroups();
  expect(groups.map((g) => g.path)).toEqual(["/departments", "/teams"]);
}

function newUser(email: string): NewUser {
  return {
    email,
    firstName: "Ada",
    lastName: "Lovelace",
    password: new Secret(PASSWORD),
    temporaryPassword: PasswordKind.Permanent,
    enabled: Enabled.Yes,
    // A `BTreeMap`: keys sorted.
    attributes: { phone: ["+1 555 0100"], title: ["Engineer"] },
  };
}

async function login(routes: App, email: string, password: string): Promise<[number, string | undefined, Value]> {
  const body = { email, password };
  const [status, headers, answer] = await call(routes, "POST", "/api/auth/login", [], body);
  const raw = headers.get("set-cookie");
  const cookie = raw === null ? undefined : (raw.split(";")[0] as string);
  return [status, cookie, answer];
}

async function users(kc: Keycloak): Promise<string> {
  const ada = await kc.createUser(newUser("ada@example.com"));
  const duplicate = await rejection(kc.createUser(newUser("ada@example.com")));
  expect(duplicate instanceof OmzError && duplicate.kind === "conflict").toBe(true);
  const user = await kc.getUser(ada);
  expect([user.email, user.displayName()]).toEqual(["ada@example.com", "Ada Lovelace"]);
  expect(user.enabled).toBe(true);
  expect(user.attributes["title"]).toEqual(["Engineer"]);
  return ada;
}

async function updateUser(kc: Keycloak, ada: string): Promise<void> {
  const patch: UserPatch = {
    firstName: "Augusta",
    attributes: { phone: [], title: ["Analyst"] },
  };
  await kc.updateUser(ada, patch);
  const user = await kc.getUser(ada);
  expect(user.firstName).toBe("Augusta");
  expect(user.attributes["title"]).toEqual(["Analyst"]);
  expect(Object.hasOwn(user.attributes, "phone")).toBe(false);
  const found = await kc.listUsers("ada@example", 0, 10);
  expect(found.map((u) => u.id)).toEqual([ada]);
  expect(await kc.listUsers("nobody@", 0, 10)).toEqual([]);
  expect(await kc.listUsers(undefined, 1, 10)).toEqual([]);
}

async function userLogin(routes: App, ada: string): Promise<string> {
  const [status, cookie, answer] = await login(routes, "ada@example.com", PASSWORD);
  expect([status, answer]).toEqual([200, answer]);
  expect(at(answer, "user", "roles")).toEqual(["member", "people:read"]);
  expect(at(answer, "user", "name")).toBe("Augusta Lovelace");
  expect(at(answer, "user", "photo_url")).toBeNull();
  expect(cookie).toBe(`omz_session=${at(answer, "session") as string}`);
  const [meStatus, , me] = await call(routes, "GET", "/api/me", [["cookie", cookie as string]]);
  expect([meStatus, at(me, "id")]).toEqual([200, ada]);
  expect(at(me, "permissions")).toEqual(["people:read"]);
  return cookie as string;
}

async function passwordAndEnabled(kc: Keycloak, routes: App, ada: string): Promise<void> {
  const [status, , answer] = await login(routes, "ada@example.com", "wrong");
  expect([status, at(answer, "error", "code")]).toEqual([401, "invalid_credentials"]);
  await kc.setPassword(ada, new Secret("another long password"));
  expect((await login(routes, "ada@example.com", "another long password"))[0]).toBe(200);
  await kc.setEnabled(ada, Enabled.No);
  expect((await kc.getUser(ada)).enabled).toBe(false);
  expect((await login(routes, "ada@example.com", "another long password"))[0]).not.toBe(200);
  await kc.setEnabled(ada, Enabled.Yes);
}

async function adminSession(kc: Keycloak, routes: App): Promise<string> {
  const admin = await kc.createUser(newUser("grace@example.com"));
  await kc.grantRoles(admin, ["admin"]);
  const direct = (await kc.userRoles(admin)).toSorted();
  expect(direct).toEqual(["admin", `default-roles-${realm()}`]);
  const [status, , answer] = await login(routes, "grace@example.com", PASSWORD);
  expect([status, answer]).toEqual([200, answer]);
  expect((at(answer, "user", "permissions") as Value[]).length).toBeGreaterThanOrEqual(6);
  return `Bearer ${at(answer, "session") as string}`;
}

function find(listed: Value, name: string): Value | undefined {
  const items = at(listed, "items");
  if (!Array.isArray(items)) return undefined;
  return items.find((r: Value) => at(r, "name") === name);
}

async function rolesAndCustomRole(routes: App, admin: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  let [status, , listed] = await call(routes, "GET", "/api/v1/access/roles", auth);
  expect([status, listed]).toEqual([200, listed]);
  const member = find(listed, "member");
  expect(at(member, "kind")).toBe("builtin");
  expect(at(member, "permissions")).toEqual(["people:read"]);
  expect(at(find(listed, "people:write"), "permissions")).toEqual(["people:read", "people:write"]);
  expect(find(listed, `default-roles-${realm()}`)).toBeUndefined();

  const body = { name: "auditor", description: "Reads access", permissions: ["access:admin"] };
  let created: Value;
  [status, , created] = await call(routes, "POST", "/api/v1/access/roles", auth, body);
  expect([status, created]).toEqual([201, created]);
  [, , listed] = await call(routes, "GET", "/api/v1/access/roles", auth);
  const auditor = find(listed, "auditor");
  expect(at(auditor, "kind")).toBe("custom");
  expect(at(auditor, "description")).toBe("Reads access");
  expect(at(auditor, "permissions")).toEqual(["access:read", "access:write", "access:admin"]);
}

async function userRoleChanges(kc: Keycloak, routes: App, admin: string, [ada, cookie]: [string, string]): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const path = `/api/v1/access/users/${ada}/roles`;
  const body = { roles: ["auditor", "guest"] };
  const [status, , set] = await call(routes, "PUT", path, auth, body);
  expect([status, set]).toEqual([200, set]);
  expect(at(set, "roles")).toEqual(["auditor", "guest"]);
  expect(at(set, "permissions")).toEqual(["access:read", "access:write", "access:admin", "people:read"]);
  const [, , got] = await call(routes, "GET", path, auth);
  expect(at(got, "roles")).toEqual(at(set, "roles"));
  const direct = (await kc.userRoles(ada)).toSorted();
  expect(direct).toEqual(["auditor", "guest"]);
  const [, , me] = await call(routes, "GET", "/api/me", [["cookie", cookie]]);
  expect(at(me, "roles")).toEqual([
    "access:admin",
    "access:read",
    "access:write",
    "auditor",
    "guest",
    "people:read",
  ]);
}

async function deleteCustomRole(kc: Keycloak, routes: App, admin: string, ada: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  let [status] = await call(routes, "DELETE", "/api/v1/access/roles/admin", auth);
  expect(status).toBe(400);
  await kc.revokeRoles(ada, ["auditor"]);
  const [, , again] = await login(routes, "ada@example.com", "another long password");
  expect(at(again, "user", "roles")).toEqual(["guest", "people:read"]);
  [status] = await call(routes, "DELETE", "/api/v1/access/roles/auditor", auth);
  expect(status).toBe(204);
  const [, , listed] = await call(routes, "GET", "/api/v1/access/roles", auth);
  expect(find(listed, "auditor")).toBeUndefined();
}

async function keyOnAccessApi(routes: App, admin: string, ada: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  let [status, , created] = await call(routes, "POST", "/api/keys", auth, { name: "cli", scopes: ["access:read"] });
  expect(status).toBe(201);
  const key = `Bearer ${at(created, "token") as string}`;
  let found: Value;
  [status, , found] = await call(routes, "GET", "/api/v1/access/users?search=ada%40example&max=5", [
    ["authorization", key],
  ]);
  expect([status, found]).toEqual([200, found]);
  expect(at(found, "items")).toEqual([
    { id: ada, email: "ada@example.com", name: "Augusta Lovelace", enabled: true },
  ]);
  void created;
}

async function createdGroup(kc: Keycloak, routes: App, admin: string): Promise<[string, string]> {
  const auth: [string, string][] = [["authorization", admin]];
  const teams = (await kc.listGroups()).find((g) => g.path === "/teams");
  if (teams === undefined) throw new Error("no /teams group");
  const body = { name: "platform", parent_id: teams.id };
  const [status, , group] = await call(routes, "POST", "/api/v1/access/groups", auth, body);
  expect([status, group]).toEqual([201, group]);
  expect([at(group, "path"), at(group, "parent_id")]).toEqual(["/teams/platform", teams.id]);
  const id = at(group, "id") as string;
  const [, , listed] = await call(routes, "GET", "/api/v1/access/groups", auth);
  const paths = names(at(listed, "items") as Value[], "path");
  expect(paths).toEqual(["/departments", "/teams", "/teams/platform"]);

  return [teams.id, id];
}

async function groupMembers(
  kc: Keycloak,
  routes: App,
  admin: string,
  ada: string,
  [teams, id]: [string, string],
): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const member = `/api/v1/access/groups/${id}/members/${ada}`;
  const members = `/api/v1/access/groups/${id}/members`;
  expect((await call(routes, "PUT", member, auth))[0]).toBe(204);
  let [, , listed] = await call(routes, "GET", members, auth);
  expect(at(listed, "items", 0, "id")).toBe(ada);
  const mine = await kc.userGroups(ada);
  expect(mine.map((g) => g.path)).toEqual(["/teams/platform"]);
  expect(await kc.groupMembers(teams)).toEqual([]);
  expect((await call(routes, "DELETE", member, auth))[0]).toBe(204);
  [, , listed] = await call(routes, "GET", members, auth);
  expect(at(listed, "items")).toEqual([]);
  expect((await call(routes, "PUT", member, auth))[0]).toBe(204);
}

async function groupRoles(routes: App, admin: string, [ada, cookie]: [string, string], id: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const path = `/api/v1/access/groups/${id}/roles`;
  const body = { roles: ["people:write"] };
  const [status, , set] = await call(routes, "PUT", path, auth, body);
  expect([status, set]).toEqual([200, set]);
  const granted = { roles: ["people:write"], permissions: ["people:read", "people:write"] };
  expect(set).toEqual(granted);
  expect((await call(routes, "GET", path, auth))[2]).toEqual(granted);
  const user = `/api/v1/access/users/${ada}/roles`;
  const [, , direct] = await call(routes, "GET", user, auth);
  expect(direct).toEqual({ roles: ["guest"], permissions: ["people:read", "people:write"] });
  let [, , me] = await call(routes, "GET", "/api/me", [["cookie", cookie]]);
  expect(at(me, "roles")).toEqual(["guest", "people:read", "people:write"]);
  const [, , cleared] = await call(routes, "PUT", path, auth, { roles: [] });
  expect(cleared).toEqual({ roles: [], permissions: [] });
  [, , me] = await call(routes, "GET", "/api/me", [["cookie", cookie]]);
  expect(at(me, "roles")).toEqual(["guest", "people:read"]);
}

async function updateCustomRole(routes: App, admin: string, cookie: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  let body: Value = { description: "Reads people", permissions: ["people:read", "people:write"] };
  const [status, , first] = await call(routes, "PUT", "/api/v1/access/roles/auditor", auth, body);
  expect([status, first]).toEqual([200, first]);
  expect(first).toEqual({
    name: "auditor",
    description: "Reads people",
    kind: "custom",
    permissions: ["people:read", "people:write"],
  });
  body = { permissions: ["people:write"] };
  const [, , updated] = await call(routes, "PUT", "/api/v1/access/roles/auditor", auth, body);
  expect(at(updated, "description")).toBe("Reads people");
  const [, , listed] = await call(routes, "GET", "/api/v1/access/roles", auth);
  const auditor = find(listed, "auditor");
  expect(at(auditor, "permissions")).toEqual(["people:read", "people:write"]);
  expect(at(auditor, "description")).toBe("Reads people");
  const [, , me] = await call(routes, "GET", "/api/me", [["cookie", cookie]]);
  expect(at(me, "roles")).toEqual(["auditor", "guest", "people:read", "people:write"]);
}

async function deleteGroup(routes: App, admin: string, id: string): Promise<void> {
  const auth: [string, string][] = [["authorization", admin]];
  const path = `/api/v1/access/groups/${id}`;
  expect((await call(routes, "DELETE", path, auth))[0]).toBe(204);
  expect((await call(routes, "DELETE", path, auth))[0]).toBe(404);
}

function sso(id: string): GoogleSso {
  return { client_id: id, client_secret: new Secret("dummy-secret") };
}

async function google(state: AppState, kc: Keycloak, routes: App): Promise<void> {
  const provider = kc.url(["identity-provider", "instances", "google"]);
  await configureGoogle(state, sso("first.example"));
  await configureGoogle(state, sso("second.example"));
  const rep = await kc.getJson<Value>(new URL(provider), "identity provider");
  expect([at(rep, "config", "clientId"), at(rep, "trustEmail")]).toEqual(["second.example", true]);
  let [, , providers] = await call(routes, "GET", "/api/auth/providers", []);
  expect([at(providers, "password"), at(providers, "google")]).toEqual([true, true]);
  await proxy(routes);
  await configureGoogle(state, undefined);
  await configureGoogle(state, undefined);
  const gone = await rejection(kc.getJson<Value>(provider, "identity provider"));
  expect(gone instanceof OmzError && gone.kind === "not_found").toBe(true);
  [, , providers] = await call(routes, "GET", "/api/auth/providers", []);
  expect(at(providers, "google")).toBe(false);
}

/// `reconfigure` takes Google sign-in's state from Keycloak, whatever the server last stored.
async function googleStateComesFromKeycloak(state: AppState, routes: App): Promise<void> {
  await configureGoogle(state, sso("third.example"));
  await storedGoogleIsOverwritten(state, routes);
  await configureGoogle(state, undefined);
  await storedGoogleIsOverwritten(state, routes);
}

async function storedGoogleIsOverwritten(state: AppState, routes: App): Promise<void> {
  const [, , before] = await call(routes, "GET", "/api/auth/providers", []);
  const wrong = at(before, "google") !== true;
  await settings.set(state.db().sql, GOOGLE_SETTING, wrong);
  await reconfigure(state);
  const [, , after] = await call(routes, "GET", "/api/auth/providers", []);
  expect(at(after, "google")).toEqual(at(before, "google"));
}

async function proxy(routes: App): Promise<void> {
  const host: [string, string][] = [["host", "work.example.com"]];
  const name = realm();
  const discovery = `/kc/realms/${name}/.well-known/openid-configuration`;
  let [status, headers, body] = await call(routes, "GET", discovery, host);
  expect(status).toBe(200);
  expect(at(body, "issuer")).toBe(`${PUBLIC}/kc/realms/${name}`);
  [status, headers] = await call(routes, "GET", "/api/auth/google/start", host);
  expect(status).toBe(303);
  const start = new URL(headers.get("location") as string);
  const relative = `${start.pathname}?${start.search.slice(1)}`;
  [status, headers] = await call(routes, "GET", relative, host);
  expect([status, status >= 300 && status < 400]).toEqual([status, true]);
  const broker = headers.get("location") as string;
  expect([
    broker,
    broker.includes(`/kc/realms/${name}/broker/google/login`) || broker.includes("login-actions"),
  ]).toEqual([broker, true]);
}

async function audited(state: AppState): Promise<void> {
  const rows = await state.db().sql.unsafe("SELECT action FROM omz.audit_log ORDER BY at, id");
  const actions = rows.map((r) => (r as Record<string, string>)["action"]);
  expect(actions).toEqual([
    "access.role.create",
    "access.user_roles.set",
    "access.role.update",
    "access.role.update",
    "access.role.delete",
    "access.group.create",
    "access.group.member_add",
    "access.group.member_remove",
    "access.group.member_add",
    "access.group_roles.set",
    "access.group_roles.set",
    "access.group.delete",
  ]);
}
