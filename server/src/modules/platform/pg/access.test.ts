// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set; otherwise it returns early.
// It makes the realm `dev-platform-access-<pid>` and deletes it at the end.

import { describe, expect, test } from "bun:test";

import { Actor, type AppState, Config, OmzError, Secret, settings } from "../../../core/index.ts";
import { bootstrap, kc, spec as identitySpec, withdraw } from "../../identity/index.ts";
import { sync } from "../apis/access.ts";
import { API, type App, app, partsSpec, TempDb, user, type Value } from "./harness.ts";

const REALM = `dev-platform-access-${process.pid}`;
const LEVELS = ["x.parts:admin", "x.parts:read", "x.parts:write"];

function keycloak(): Config["keycloak"] | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const name = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || name === undefined || password === undefined) return undefined;
  return { url, adminUser: name, adminPassword: new Secret(password) };
}

async function dropRealm(state: AppState): Promise<void> {
  const master = await kc.Keycloak.master(state, REALM);
  try {
    await master.send(master.request("DELETE", master.url([])), "realm");
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return;
    throw error;
  }
}

function names(reps: unknown[]): string[] {
  return reps
    .flatMap((rep: unknown) => {
      const name = typeof rep === "object" && rep !== null ? (rep as Record<string, unknown>)["name"] : undefined;
      return typeof name === "string" ? [name] : [];
    })
    .toSorted();
}

/** The realm roles named `x.parts:*`. */
async function partsRoles(state: AppState): Promise<string[]> {
  const client = await kc.Keycloak.new(state);
  const url = client.url(["roles"]);
  url.searchParams.append("search", "x.parts:");
  return names(await client.getJson<unknown[]>(url, "role")).filter((n) => n.startsWith("x.parts:"));
}

/** The names of the roles `role` holds directly. */
async function composites(state: AppState, role: string): Promise<string[]> {
  const client = await kc.Keycloak.new(state);
  return names(await client.getJson<unknown[]>(client.url(["roles", role, "composites"]), "role"));
}

/** The `x.parts:*` ids of Access's permission catalog. */
function catalogued(listing: Value): string[] {
  const items: Value[] = Array.isArray(listing) ? listing : (listing?.items ?? []);
  return items
    .map((p) => String(p.id))
    .filter((id) => id.startsWith("x.parts:"))
    .toSorted();
}

/** Runs `body` on the platform and access modules, a fresh database and a fresh realm; skips without the env. */
async function withRealm(body: (platform: App) => Promise<void>): Promise<void> {
  const live = keycloak();
  if (live === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  const db = await TempDb.create();
  if (db === null) return;
  try {
    const config = Config.default();
    config.keycloak = live;
    const platform = await app(db.url, [identitySpec()], config);
    try {
      await settings.set(platform.state.db().pool(), kc.REALM_SETTING, REALM);
      await dropRealm(platform.state);
      await bootstrap(platform.state);
      await body(platform);
    } finally {
      await dropRealm(platform.state);
      await platform.close();
    }
  } finally {
    await db.drop();
  }
}

describe("config API permissions (PostgreSQL and Keycloak)", () => {
  test("config_api_permissions_are_roles_access_can_grant", () => withRealm(grantable), 60_000);

  test("a_member_granted_a_config_api_uses_it_and_its_plugin_until_it_is_deleted", () => withRealm(granted), 60_000);
});

/** Creates, grants, restarts, archives and purges the `parts` API, checking its roles and the catalog. */
async function grantable(platform: App): Promise<void> {
  const state = platform.state;
  const admin = user(["admin"]);
  await platform.ok(admin, "POST", API, { slug: "parts", spec: partsSpec() });
  // Creating the API made its roles, as installing a service module does for the module's.
  expect(await partsRoles(state)).toEqual(LEVELS);
  expect(await composites(state, "x.parts:write")).toEqual(["x.parts:read"]);
  expect(await composites(state, "x.parts:admin")).toEqual(["x.parts:read", "x.parts:write"]);
  expect(await composites(state, "admin")).toContain("x.parts:admin");
  expect(catalogued(await platform.get(admin, "/api/v1/access/permissions"))).toEqual(LEVELS);
  // Access grants them through a role of its own.
  const role = { name: "parts-editors", permissions: ["x.parts:read", "x.parts:write"] };
  const [created] = await platform.send(admin, "POST", "/api/v1/access/roles", role);
  expect(created).toBe(201);
  expect(await composites(state, "parts-editors")).toEqual(["x.parts:read", "x.parts:write"]);
  // A restart: the catalog starts empty, then the start puts every stored API back; the bootstrap keeps the roles.
  withdraw("x.parts");
  expect(catalogued(await platform.get(admin, "/api/v1/access/permissions"))).toEqual([]);
  await sync(state);
  await bootstrap(state);
  expect(catalogued(await platform.get(admin, "/api/v1/access/permissions"))).toEqual(LEVELS);
  expect(await composites(state, "admin")).toContain("x.parts:admin");
  expect(await composites(state, "parts-editors")).toEqual(["x.parts:read", "x.parts:write"]);
  // Archiving keeps the permissions and every grant of them, a start too, and a save that restores finds them.
  expect(await platform.status(admin, "DELETE", `${API}/parts`)).toBe(204);
  expect(await partsRoles(state)).toEqual(LEVELS);
  expect(await composites(state, "parts-editors")).toEqual(["x.parts:read", "x.parts:write"]);
  expect(catalogued(await platform.get(admin, "/api/v1/access/permissions"))).toEqual(LEVELS);
  await sync(state);
  expect(await composites(state, "parts-editors")).toEqual(["x.parts:read", "x.parts:write"]);
  await platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() });
  expect(await partsRoles(state)).toEqual(LEVELS);
  expect(await composites(state, "parts-editors")).toEqual(["x.parts:read", "x.parts:write"]);
  expect(catalogued(await platform.get(admin, "/api/v1/access/permissions"))).toEqual(LEVELS);
  // A purge takes them away, and every grant of them; a start then leaves them gone.
  expect(await platform.status(admin, "DELETE", `${API}/parts?mode=purge`)).toBe(204);
  expect(await partsRoles(state)).toEqual([]);
  expect(await composites(state, "parts-editors")).toEqual([]);
  await sync(state);
  expect(await partsRoles(state)).toEqual([]);
  expect(catalogued(await platform.get(admin, "/api/v1/access/permissions"))).toEqual([]);
}

/** A plugin whose pages need both `tasks` permissions, as examples/tasks-board declares them. */
const BOARD = "/api/v1/platform/plugins/example.tasks-board";
const BOARD_MANIFEST = {
  version: "0.1.2",
  remote: { name: "example_tasks_board" },
  requires: ["x.tasks:read", "x.tasks:write"],
  exposes: { "./Board": { kind: "page" } },
  contributes: {
    spaces: [{ id: "tasks", name: "Tasks", home: "board" }],
    pages: [{ id: "board", title: "Tasks board", component: "./Board" }],
    nav: [{ space: "tasks", page: "board", label: "Board" }],
  },
};

/** A person in the realm with only the default roles; their id. */
async function newMember(state: AppState): Promise<string> {
  const client = await kc.Keycloak.new(state);
  const rep = { username: "member", email: "member@example.com", firstName: "Mem", lastName: "Ber", enabled: true };
  await client.send(client.request("POST", client.url(["users"])).json(rep), "user");
  const url = client.url(["users"]);
  url.searchParams.append("email", "member@example.com");
  url.searchParams.append("exact", "true");
  const [found] = await client.getJson<Value[]>(url, "user");
  return String(found.id);
}

/** The member's session as Keycloak's token would carry it: every realm role they hold, composites expanded. */
async function signedIn(state: AppState, id: string): Promise<Actor> {
  const client = await kc.Keycloak.new(state);
  const url = client.url(["users", id, "role-mappings", "realm", "composite"]);
  return Actor.user({ id, email: "member@example.com", roles: names(await client.getJson<unknown[]>(url, "user")) });
}

/** The `plugin:` pages of the layout `who` resolves. */
async function pluginPages(platform: App, who: Actor): Promise<string[]> {
  const layout = await platform.get(who, "/api/v1/platform/layout/resolved");
  return Object.keys(layout.pages).filter((page) => page.startsWith("plugin:"));
}

/**
 * The tasks API, a role with both its permissions granted to a member, and the board plugin that needs them.
 * The member reads the records and sees the board once granted. Archiving the API keeps the grant, so the member
 * reads the records again after a restore; purging it takes the grant away.
 */
async function granted(platform: App): Promise<void> {
  const state = platform.state;
  const admin = user(["admin"]);
  const spec = { title: "Tasks", fields: { name: { type: "string" } } };
  await platform.ok(admin, "POST", API, { slug: "tasks", spec });
  await platform.ok(admin, "PUT", BOARD, { name: "Tasks board" });
  const version = { url: "https://cdn.example.com/remoteEntry.js", manifest: BOARD_MANIFEST };
  await platform.ok(admin, "POST", `${BOARD}/versions`, version);
  await platform.ok(admin, "PATCH", BOARD, { enabled: true, audience: { everyone: true } });
  const id = await newMember(state);
  let member = await signedIn(state, id);
  expect(await platform.status(member, "GET", "/api/v1/x/tasks")).toBe(403);
  expect(await pluginPages(platform, member)).toEqual([]);
  const role = { name: "board-users", permissions: ["x.tasks:read", "x.tasks:write"] };
  expect(await platform.status(admin, "POST", "/api/v1/access/roles", role)).toBe(201);
  const grant = { roles: ["member", "board-users"] };
  const roles = await platform.ok(admin, "PUT", `/api/v1/access/users/${id}/roles`, grant);
  expect(JSON.stringify(roles)).toContain("board-users");
  member = await signedIn(state, id);
  expect(member.can("x.tasks:read") && member.can("x.tasks:write")).toBe(true);
  expect(await platform.status(member, "GET", "/api/v1/x/tasks")).toBe(200);
  expect(await pluginPages(platform, member)).toEqual(["plugin:example.tasks-board/board"]);
  // Deleting the API (an archive) hides its records and keeps the member's grant for the restore.
  expect(await platform.status(admin, "DELETE", `${API}/tasks`)).toBe(204);
  expect(await composites(state, "board-users")).toEqual(["x.tasks:read", "x.tasks:write"]);
  member = await signedIn(state, id);
  expect(await platform.status(member, "GET", "/api/v1/x/tasks")).toBe(404);
  await platform.ok(admin, "PUT", `${API}/tasks`, { spec });
  member = await signedIn(state, id);
  expect(await platform.status(member, "GET", "/api/v1/x/tasks")).toBe(200);
  expect(await pluginPages(platform, member)).toEqual(["plugin:example.tasks-board/board"]);
  // A purge takes the permissions away, and with them the member's grant.
  expect(await platform.status(admin, "DELETE", `${API}/tasks?mode=purge`)).toBe(204);
  expect(await composites(state, "board-users")).toEqual([]);
  member = await signedIn(state, id);
  expect([member.can("x.tasks:read"), member.can("x.tasks:write")]).toEqual([false, false]);
  expect(await pluginPages(platform, member)).toEqual([]);
}
