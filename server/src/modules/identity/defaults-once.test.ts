// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set.
// Each test makes a realm named after the process and deletes it at the end.
//
// The `member` and `guest` roles get each module's default grants once.
// A grant an admin takes away stays away after a restart; v0.2.5 set every default again at each start.

import { Hono } from "hono";
import { expect, test } from "bun:test";

import { type AppState, Config, type ModuleSpec, OmzError, type OmzEnv, Secret, settings } from "../../core/index.ts";
import { emptyOpenApi } from "../../core/openapi.ts";
import { forgetUsers } from "./auth.ts";
import { bootstrap, bootstrapModule, spec } from "./index.ts";
import { type ModuleAccess, registerModule, unregisterModule, withdraw } from "./modules.ts";
import { Enabled, Keycloak, PasswordKind, REALM_SETTING } from "./kc.ts";
import { createSession } from "./store.ts";
import { at, people, stateWith, TempDb, type Value } from "./testing.ts";

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
}

function module(id: string, name: string): ModuleSpec {
  return { id, name, defaultEnabled: true, migrations: null, routes: () => new Hono<OmzEnv>(), openapi: emptyOpenApi };
}

async function dropRealm(state: AppState, realm: string): Promise<void> {
  const kc = await Keycloak.master(state, realm);
  try {
    await kc.send(kc.request("DELETE", kc.url([])), "realm");
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return;
    throw error;
  }
}

async function composites(kc: Keycloak, role: string): Promise<string[]> {
  const reps = await kc.getJson<Value[]>(kc.url(["roles", role, "composites"]), "role");
  return reps.flatMap((r) => (typeof at(r, "name") === "string" ? [at(r, "name") as string] : [])).toSorted();
}

async function dropComposite(kc: Keycloak, role: string, names: string[]): Promise<void> {
  const reps = await kc.roleReps(names);
  await kc.send(kc.request("DELETE", kc.url(["roles", role, "composites"])).json(reps), "role");
}

test("a default grant an admin took away from member or guest stays away after a restart; a new install gets them all", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const realm = `dev-defaults-once-${process.pid}`;
  const state = await stateWith(cfg, db, [spec(), people(), module("tasks", "Tasks"), module("drive", "Drive")]);
  await settings.set(state.db().sql, REALM_SETTING, realm);
  await dropRealm(state, realm);
  try {
    // A new server: members and guests get every default.
    await bootstrap(state);
    const kc = await Keycloak.master(state, realm);
    const member = await composites(kc, "member");
    for (const granted of ["people:read", "tasks:read", "tasks:write", "drive:read", "drive:write"]) expect(member).toContain(granted);
    expect(await composites(kc, "guest")).toContain("people:read");

    // An admin takes some away, then the server restarts twice.
    // Write holds read, so taking read away takes write too.
    await dropComposite(kc, "member", ["drive:read", "drive:write", "tasks:read", "tasks:write"]);
    await dropComposite(kc, "guest", ["people:read"]);
    await bootstrap(state);
    await bootstrap(state);
    const after = await composites(kc, "member");
    for (const gone of ["drive:read", "drive:write", "tasks:read", "tasks:write"]) expect(after).not.toContain(gone);
    expect(after).toContain("people:read");
    expect(await composites(kc, "guest")).not.toContain("people:read");
    // A member's next request: Drive and Tasks are refused, People still answers.
    const ada = await kc.createUser({
      email: "ada@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
      password: new Secret("Defaults-once-1"),
      temporaryPassword: PasswordKind.Permanent,
      enabled: Enabled.Yes,
      attributes: {},
    });
    const session = await createSession(state, ada);
    const actor = await state.authenticator()(state, new Headers([["authorization", `Bearer ${session}`]]));
    expect([actor.can("drive:read"), actor.can("tasks:read"), actor.can("people:read")]).toEqual([false, false, true]);

    // A built-in module that wakes later, once a service module under its id is gone, gets its defaults then.
    await kc.send(kc.request("DELETE", kc.url(["roles", "drive:write"])), "role");
    await bootstrapModule(state, "drive");
    const woken = await composites(kc, "member");
    expect(woken).toContain("drive:read");
    expect(woken).toContain("drive:write");
  } finally {
    forgetUsers();
    await dropRealm(state, realm);
    await state.db().close();
  }
}, 300_000);

function procure(version: string, member: string[]): ModuleAccess {
  return { id: "procure", permissions: { "procure:approve": `Approves orders (${version})` }, defaults: { member } };
}

function hello(member: string[]): ModuleAccess {
  return { id: "hello", permissions: {}, defaults: { member } };
}

/// A member's actor on their next request.
async function memberCan(state: AppState, id: string, permissions: string[]): Promise<boolean[]> {
  forgetUsers();
  const session = await createSession(state, id);
  const actor = await state.authenticator()(state, new Headers([["authorization", `Bearer ${session}`]]));
  return permissions.map((permission) => actor.can(permission));
}

test("a module's defaults come with its first install only: not at the first v0.3.0 start, an update or a restart", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const realm = `dev-defaults-first-${process.pid}`;
  const state = await stateWith(cfg, db, [spec(), people(), module("tasks", "Tasks"), module("drive", "Drive")]);
  const sql = state.db().sql;
  await settings.set(sql, REALM_SETTING, realm);
  await dropRealm(state, realm);
  try {
    // A v0.2.5 server: procure 0.2.4 installed, member without procure:read or tasks:read, no Drive yet, no record.
    await bootstrap(state);
    await registerModule(state, procure("0.2.4", []));
    const kc = await Keycloak.master(state, realm);
    await dropComposite(kc, "member", ["tasks:read", "tasks:write"]);
    for (const level of ["admin", "write", "read"]) await kc.send(kc.request("DELETE", kc.url(["roles", `drive:${level}`])), "role");
    await sql.unsafe("DELETE FROM omz.settings WHERE key = 'access.role_defaults_given'");
    const ada = await kc.createUser({
      email: "ada@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
      password: new Secret("Defaults-first-1"),
      temporaryPassword: PasswordKind.Permanent,
      enabled: Enabled.Yes,
      attributes: {},
    });

    // (1) The first v0.3.0 start, then the catalog follow to procure 0.2.5, which lists member defaults.
    withdraw("procure");
    await bootstrap(state);
    await registerModule(state, procure("0.2.5", ["procure:read", "procure:write"]));
    const member = await composites(kc, "member");
    expect(member).not.toContain("procure:read");
    expect(member).not.toContain("tasks:read");
    // Drive is new in v0.3.0: this start is its first install.
    expect(member).toContain("drive:read");
    expect(await memberCan(state, ada, ["procure:read", "tasks:read", "drive:read"])).toEqual([false, false, true]);

    // (3) A module installed for the first time on v0.3.0 gives its defaults.
    await registerModule(state, hello(["hello:read"]));
    expect(await memberCan(state, ada, ["hello:read"])).toEqual([true]);

    // (2) An admin takes the default away; an update that lists more defaults, then a restart, give nothing back.
    await dropComposite(kc, "member", ["hello:read"]);
    await registerModule(state, hello(["hello:read", "hello:write"]));
    withdraw("hello");
    await bootstrap(state);
    await registerModule(state, hello(["hello:read", "hello:write"]));
    expect(await memberCan(state, ada, ["hello:read", "hello:write"])).toEqual([false, false]);

    // Removed with its roles and installed again: a new first install.
    await unregisterModule(state, "hello");
    await registerModule(state, hello(["hello:read"]));
    expect(await memberCan(state, ada, ["hello:read"])).toEqual([true]);
  } finally {
    withdraw("hello");
    withdraw("procure");
    forgetUsers();
    await dropRealm(state, realm);
    await state.db().close();
  }
}, 300_000);
