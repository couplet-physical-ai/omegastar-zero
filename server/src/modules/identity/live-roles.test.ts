// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set.
// It recreates the realm `dev-identity-roles` and deletes it at the end.
// With `OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS` set, the realm name ends in the process id.

import { expect, test } from "bun:test";

import { type AppState, Config, OmzError, Secret, settings } from "../../core/index.ts";
import { plannedPermissions } from "./bootstrap.ts";
import { bootstrap, spec } from "./index.ts";
import { Enabled, Keycloak, PasswordKind, REALM_SETTING } from "./kc.ts";
import { registerModule, unregisterModule, withdraw } from "./modules.ts";
import { app, at, call, people, stateWith, TempDb, type Value } from "./testing.ts";

function realm(): string {
  return process.env["OMZ_TEST_KEYCLOAK_REALM_PER_PROCESS"] !== undefined
    ? `dev-identity-roles-${process.pid}`
    : "dev-identity-roles";
}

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

async function composites(kc: Keycloak, role: string): Promise<string[]> {
  const reps = await kc.getJson<Value[]>(kc.url(["roles", role, "composites"]), "role");
  return reps.flatMap((r) => (typeof at(r, "name") === "string" ? [at(r, "name") as string] : [])).toSorted();
}

test("planned_permissions_are_the_levels_of_the_built_in_modules", () => {
  const managed = plannedPermissions(["access", "people"]);
  expect([...managed].toSorted()).toEqual([
    "access:admin",
    "access:read",
    "access:write",
    "people:admin",
    "people:read",
    "people:write",
  ]);
  for (const kept of ["hello:read", "hello:admin", "notify:send", "people:export", "default-roles-x"]) {
    expect([kept, managed.has(kept)]).toEqual([kept, false]);
  }
});

test("a_restart_keeps_the_grants_of_added_modules", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  await settings.set(state.db().sql, REALM_SETTING, realm());
  await dropRealm(state);
  try {
    await bootstrap(state);
    // A service module with a default for `member`, as an installed add-on declares it.
    await registerModule(state, {
      id: "hello",
      permissions: { "hello:greet": "Greets people" },
      defaults: { member: ["hello:read"], guest: [] },
    });
    // A built-in module with a permission of its own, as `notify:send`.
    await registerModule(state, { id: "people", permissions: { "people:export": "Exports people" }, defaults: {} });
    const kc = await Keycloak.master(state, realm());
    // A built-in level bootstrap does not plan for `member`: the restart must take it back.
    const stray = await kc.roleReps(["access:write"]);
    await kc.send(kc.request("POST", kc.url(["roles", "member", "composites"])).json(stray), "role");

    // The server restarts: bootstrap runs again before the services announce their modules.
    withdraw("hello");
    await bootstrap(state);

    const member = await composites(kc, "member");
    expect(member).toContain("hello:read");
    expect(member).not.toContain("access:write");
    expect(await composites(kc, "guest")).not.toContain("hello:read");
    const admin = await composites(kc, "admin");
    expect(admin).toContain("hello:admin");
    expect(admin).toContain("people:admin");
    expect(await composites(kc, "hello:admin")).toEqual(["hello:greet", "hello:read", "hello:write"]);
    expect(await composites(kc, "people:admin")).toEqual(["people:export", "people:read", "people:write"]);
  } finally {
    withdraw("hello");
    await dropRealm(state);
    await state.db().close();
    await db.drop();
  }
}, 300_000);

/// The composites that v0.2.5's bootstrap took away at each restart.
async function dropComposite(kc: Keycloak, role: string, names: string[]): Promise<void> {
  const reps = await kc.roleReps(names);
  await kc.send(kc.request("DELETE", kc.url(["roles", role, "composites"])).json(reps), "role");
}

/// A server upgraded from v0.2.5 has lost the grants v0.2.5 removed at its restarts, and v0.2.5 listed them as gone.
/// The first v0.3.0 start and an update of the module keep them gone; the module's own roles are made again.
test("the_first_start_after_v0_2_5_keeps_the_grants_v0_2_5_listed", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  await settings.set(state.db().sql, REALM_SETTING, realm());
  await dropRealm(state);
  const hello = { id: "hello", permissions: { "hello:greet": "Greets people" }, defaults: { member: ["hello:read"] } };
  const extra = { id: "people", permissions: { "people:export": "Exports people" }, defaults: {} };
  try {
    await bootstrap(state);
    await registerModule(state, hello);
    await registerModule(state, extra);
    const kc = await Keycloak.master(state, realm());
    // The v0.2.5 shape: the module roles exist, the grants on the planned roles are gone, and no record of defaults.
    await dropComposite(kc, "member", ["hello:read"]);
    await dropComposite(kc, "admin", ["hello:admin"]);
    await dropComposite(kc, "people:admin", ["people:export"]);
    await state.db().sql.unsafe("DELETE FROM omz.settings WHERE key = 'access.role_defaults_given'");
    const shape = async () => ({
      member: await composites(kc, "member"),
      admin: await composites(kc, "admin"),
      helloAdmin: await composites(kc, "hello:admin"),
      peopleAdmin: await composites(kc, "people:admin"),
    });

    // A start: bootstrap, then the module is updated (a catalog follow) and registers again.
    const start = async () => {
      withdraw("hello");
      await bootstrap(state);
      await registerModule(state, hello);
      await registerModule(state, extra);
    };
    await start();
    const first = await shape();
    expect(first.member).not.toContain("hello:read");
    expect(first.admin).toContain("hello:admin");
    expect(first.helloAdmin).toEqual(["hello:greet", "hello:read", "hello:write"]);
    expect(first.peopleAdmin).toEqual(["people:export", "people:read", "people:write"]);
    await start();
    expect(await shape()).toEqual(first);
  } finally {
    withdraw("hello");
    await dropRealm(state);
    await state.db().close();
    await db.drop();
  }
}, 300_000);

const PASSWORD = "correct horse battery staple";

async function person(kc: Keycloak, email: string): Promise<string> {
  return kc.createUser({
    email,
    firstName: "Ada",
    lastName: "Lovelace",
    password: new Secret(PASSWORD),
    temporaryPassword: PasswordKind.Permanent,
    enabled: Enabled.Yes,
    attributes: {},
  });
}

async function signIn(routes: Parameters<typeof call>[0], email: string): Promise<string> {
  const [status, , answer] = await call(routes, "POST", "/api/auth/login", [], { email, password: PASSWORD });
  expect(status).toBe(200);
  return `Bearer ${at(answer, "session") as string}`;
}

/// A config API's permissions (`x.<slug>:read`, `:write`, `:admin`) are in the catalog while the config API exists.
/// The config API module registers them with `registerModule` and the id `x.<slug>`.
/// `unregisterModule` takes them away: it deletes the roles, and with them every grant.
test("a_config_api_registers_its_permissions_like_a_module", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  await settings.set(state.db().sql, REALM_SETTING, realm());
  await dropRealm(state);
  try {
    await bootstrap(state);
    const kc = await Keycloak.master(state, realm());
    const routes = app(state);
    const grace = await person(kc, "grace@example.com");
    await kc.grantRoles(grace, ["admin"]);
    const admin: [string, string][] = [["authorization", await signIn(routes, "grace@example.com")]];
    const ada = await person(kc, "ada@example.com");
    const editor = { name: "tasks-editor", description: "Edits tasks", permissions: ["x.tasks:read", "x.tasks:write"] };

    const [early, , refused] = await call(routes, "POST", "/api/v1/access/roles", admin, editor);
    expect([early, at(refused, "error", "code")]).toEqual([400, "unknown_permission"]);

    // The tasks config API is created.
    await registerModule(state, { id: "x.tasks", permissions: {}, defaults: {} });
    const [created] = await call(routes, "POST", "/api/v1/access/roles", admin, editor);
    expect(created).toBe(201);
    const [, , listed] = await call(routes, "GET", "/api/v1/access/roles", admin);
    const items = at(listed, "items") as Value[];
    const named = (name: string) => items.find((r) => at(r, "name") === name);
    expect(at(named("x.tasks:write"), "kind")).toBe("permission");
    expect(at(named("tasks-editor"), "permissions")).toEqual(["x.tasks:read", "x.tasks:write"]);
    expect(await composites(kc, "admin")).toContain("x.tasks:admin");
    const grant = `/api/v1/access/users/${ada}/roles`;
    const [granted, , roles] = await call(routes, "PUT", grant, admin, { roles: ["member", "tasks-editor"] });
    expect([granted, at(roles, "permissions")]).toEqual([200, ["people:read", "x.tasks:read", "x.tasks:write"]]);

    // The member holds both permissions: `/api/me` lists them and the config API's routes let her in.
    const member: [string, string][] = [["authorization", await signIn(routes, "ada@example.com")]];
    const [, , me] = await call(routes, "GET", "/api/me", member);
    expect(at(me, "permissions")).toEqual(["people:read", "x.tasks:read", "x.tasks:write"]);
    const actor = await state.authenticator()(state, new Headers(member));
    expect([actor.can("x.tasks:read"), actor.can("x.tasks:write"), actor.can("x.tasks:admin")]).toEqual([
      true,
      true,
      false,
    ]);

    // A restart keeps every grant.
    withdraw("x.tasks");
    await bootstrap(state);
    await registerModule(state, { id: "x.tasks", permissions: {}, defaults: {} });
    expect(await composites(kc, "admin")).toContain("x.tasks:admin");
    expect(await composites(kc, "tasks-editor")).toEqual(["x.tasks:read", "x.tasks:write"]);

    // The tasks config API is deleted: its roles go, and with them every grant.
    await unregisterModule(state, "x.tasks");
    const left = await kc.getJson<Value[]>(kc.url(["roles"]), "role");
    expect(left.filter((r) => String(at(r, "name")).startsWith("x.tasks:"))).toEqual([]);
    expect(await composites(kc, "tasks-editor")).toEqual([]);
    expect(await composites(kc, "admin")).not.toContain("x.tasks:admin");
    const [, , after] = await call(routes, "GET", "/api/me", member);
    expect(at(after, "permissions")).toEqual(["people:read"]);
    const gone = await state.authenticator()(state, new Headers(member));
    expect([gone.can("x.tasks:read"), gone.can("x.tasks:write")]).toEqual([false, false]);
    const [late, , again] = await call(routes, "POST", "/api/v1/access/roles", admin, { ...editor, name: "late" });
    expect([late, at(again, "error", "code")]).toEqual([400, "unknown_permission"]);
  } finally {
    withdraw("x.tasks");
    await dropRealm(state);
    await state.db().close();
    await db.drop();
  }
}, 300_000);
