// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set.
// Each test makes a realm of its own, named after the process, and deletes it at the end.
//
// A key made on v0.3.0 and scoped to the Member role holds what the role grants, while its owner holds it.
// It keeps a module when the module's row is written again: turned off and on, or a rollback and the update back.
// Keys made on v0.2.5 and keys that follow their owner do not change with a module's row.

import { expect, test } from "bun:test";

import { type AppState, Config, OmzError, Secret, setState, settings } from "../../core/index.ts";
import { spec as bareSpec } from "../../core/testing.ts";
import { forgetUsers } from "./auth.ts";
import { bootstrap, membership, spec } from "./index.ts";
import { Enabled, Keycloak, PasswordKind, REALM_SETTING } from "./kc.ts";
import { createApiKey } from "./store.ts";
import { app, at, call, people, stateWith, TempDb, type Value } from "./testing.ts";

const PASSWORD = "Module-age-1";
const ASKED = ["people:read", "docs:read", "docs:write", "drive:read", "drive:write", "people:write", "access:read"];

type Headers = [string, string][];

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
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

async function person(kc: Keycloak, email: string): Promise<string> {
  return kc.createUser({
    email,
    firstName: "Test",
    lastName: email.split("@")[0] ?? "Person",
    password: new Secret(PASSWORD),
    temporaryPassword: PasswordKind.Permanent,
    enabled: Enabled.Yes,
    attributes: {},
  });
}

interface World {
  state: AppState;
  kc: Keycloak;
  routes: ReturnType<typeof app>;
  admin: Headers;
  /// A member who also holds `people:write` through a custom role.
  ada: { id: string; session: Headers };
}

async function signIn(routes: World["routes"], email: string): Promise<Headers> {
  const [status, , answer] = await call(routes, "POST", "/api/auth/login", [], { email, password: PASSWORD });
  expect(status).toBe(200);
  return [["authorization", `Bearer ${at(answer, "session") as string}`]];
}

/// A realm with Access, People, Docs and Drive, an admin, and a member Ada who also holds `people:write`.
async function withRealm(name: string, run: (world: World) => Promise<void>): Promise<void> {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const realm = `dev-age-${name}-${process.pid}`;
  const modules = [{ ...bareSpec("docs", true), name: "Docs" }, { ...bareSpec("drive", true), name: "Drive" }];
  const state = await stateWith(cfg, db, [spec(), people(), ...modules]);
  state.setMembership(membership());
  await settings.set(state.db().sql, REALM_SETTING, realm);
  await dropRealm(state, realm);
  try {
    await bootstrap(state);
    const kc = await Keycloak.master(state, realm);
    const routes = app(state);
    const grace = await person(kc, "grace@example.com");
    await kc.grantRoles(grace, ["admin"]);
    const admin = await signIn(routes, "grace@example.com");
    const editor = { name: "editor", description: "Edits people", permissions: ["people:write"] };
    expect((await call(routes, "POST", "/api/v1/access/roles", admin, editor))[0]).toBe(201);
    const ada = await person(kc, "ada@example.com");
    const [granted] = await call(routes, "PUT", `/api/v1/access/users/${ada}/roles`, admin, { roles: ["member", "editor"] });
    expect(granted).toBeLessThan(300);
    await run({ state, kc, routes, admin, ada: { id: ada, session: await signIn(routes, "ada@example.com") } });
  } finally {
    forgetUsers();
    await dropRealm(state, realm);
    await state.db().close();
  }
}

/// What `/api/me` lists for `headers`, among [`ASKED`].
async function holds(world: World, headers: Headers): Promise<string[]> {
  const [status, , body] = await call(world.routes, "GET", "/api/me", headers);
  expect(status).toBe(200);
  const listed = at(body, "permissions") as string[];
  return ASKED.filter((permission) => listed.includes(permission));
}

/// Docs turned off and on, then every module row written again, as a rollback to v0.2.5 and the update back do.
async function rewriteModules(world: World): Promise<void> {
  const sql = world.state.db().sql;
  await sql.unsafe("UPDATE omz.access_api_keys SET created_at = now() - interval '1 hour'");
  await setState(world.state, "docs", "disabled");
  await setState(world.state, "docs", "enabled");
  await sql.unsafe("UPDATE omz.modules SET updated_at = now() + interval '1 minute'");
}

async function memberKey(world: World): Promise<Headers> {
  const [status, , made] = await call(world.routes, "POST", "/api/keys", world.ada.session, {
    name: "member key",
    scopes: ["member"],
  });
  expect(status).toBe(201);
  return [["authorization", `Bearer ${at(made, "token") as string}`]];
}

test("a member key made on v0.3.0 keeps Docs after Docs is turned off and on and the module rows are written again", () =>
  withRealm("keeps", async (world) => {
    const key = await memberKey(world);
    const granted = ["people:read", "docs:read", "docs:write", "drive:read", "drive:write"];
    expect(await holds(world, key)).toEqual(granted);
    await rewriteModules(world);
    expect(await holds(world, key)).toEqual(granted);
    // The list does not say it cannot reach Docs or Drive.
    const [, , listed] = await call(world.routes, "GET", "/api/keys", world.ada.session);
    expect((at(listed, "items") as Value[]).map((item) => [item["name"], item["cannot_reach"]])).toEqual([["member key", []]]);
  }));

test("keys made on v0.2.5 and keys that follow their owner do not change when a module's row is written again", () =>
  withRealm("guards", async (world) => {
    // As v0.2.5 made them: a scope-less key stored the owner's roles of the day; a key given only the Member role.
    const laptop = await createApiKey(world.state, world.ada.id, "laptop", ["member", "people:read", "docs:read"]);
    const role = await createApiKey(world.state, world.ada.id, "role", ["member"]);
    // Made on v0.3.0 by Connect an agent or omzero login.
    const [, , agent] = await call(world.routes, "POST", "/api/keys", world.ada.session, { name: "agent" });
    const ways: Record<string, Headers> = {
      laptop: [["authorization", `Bearer ${laptop.token}`]],
      role: [["authorization", `Bearer ${role.token}`]],
      agent: [["authorization", `Bearer ${at(agent, "token") as string}`]],
    };
    const now = async (): Promise<Record<string, string[]>> => {
      const out: Record<string, string[]> = {};
      for (const [name, headers] of Object.entries(ways)) out[name] = await holds(world, headers);
      return out;
    };
    const before = await now();
    expect(before).toEqual({
      // The stored set its owner still holds: no Drive, nothing more of Docs.
      laptop: ["people:read", "docs:read"],
      // A role's name opens nothing, as on v0.2.5.
      role: [],
      // What the owner holds now.
      agent: ["people:read", "docs:read", "docs:write", "drive:read", "drive:write", "people:write"],
    });
    await rewriteModules(world);
    expect(await now()).toEqual(before);
  }));

test("a member key never holds more than the role grants, and loses what its owner loses on the next request", () =>
  withRealm("bounded", async (world) => {
    const key = await memberKey(world);
    // Ada holds people:write through the editor role; the Member role does not grant it.
    expect(await holds(world, world.ada.session)).toContain("people:write");
    const [, , listed] = await call(world.routes, "GET", "/api/v1/access/roles", world.admin);
    const member = (at(listed, "items") as Value[]).find((role) => role["name"] === "member");
    const memberGrants = (member?.["permissions"] ?? []) as string[];
    const held = await holds(world, key);
    expect(held).not.toContain("people:write");
    expect(held.filter((permission) => !memberGrants.includes(permission))).toEqual([]);
    // An admin takes the Member role from Ada: the key's next request holds nothing of it.
    const [taken] = await call(world.routes, "PUT", `/api/v1/access/users/${world.ada.id}/roles`, world.admin, {
      roles: ["editor"],
    });
    expect(taken).toBeLessThan(300);
    // people:read stays: Ada still holds it, since people:write holds people:read.
    expect(await holds(world, key)).toEqual(["people:read"]);
  }));
