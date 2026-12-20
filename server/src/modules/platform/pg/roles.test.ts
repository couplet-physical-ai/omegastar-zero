// What archive, restore, purge and the start do to a config API's roles and their grants, on an in-memory
// Keycloak realm (pg/realm.ts). Needs `OMZ_TEST_DATABASE_URL`; returns early without it.
// pg/access.test.ts runs the same steps against a real Keycloak when one is configured.

import { describe, expect, test } from "bun:test";

import { Config } from "../../../core/index.ts";
import { spec as identitySpec } from "../../identity/index.ts";
import { sync } from "../apis/access.ts";
import { API, type App, app, partsSpec, TempDb, user, type Value } from "./harness.ts";
import { type FakeRealm, fakeRealm } from "./realm.ts";

const LEVELS = ["x.parts:admin", "x.parts:read", "x.parts:write"];
const EDITORS = { name: "parts-editors", permissions: ["x.parts:read", "x.parts:write"] };

/** The `x.parts:*` ids of Access's permission catalog. */
async function catalogued(platform: App): Promise<string[]> {
  const listing: Value = await platform.get(user(["admin"]), "/api/v1/access/permissions");
  const items: Value[] = listing.items;
  return items.map((p) => String(p.id)).filter((id) => id.startsWith("x.parts:")).toSorted();
}

/** The permissions Access shows for the custom role `parts-editors`. */
async function editors(platform: App): Promise<string[]> {
  const listing: Value = await platform.get(user(["admin"]), "/api/v1/access/roles");
  const role: Value = (listing.items as Value[]).find((r) => r.name === EDITORS.name);
  return role === undefined ? [] : (role.permissions as string[]).toSorted();
}

function partsRoles(realm: FakeRealm): string[] {
  return realm.roles().filter((name) => name.startsWith("x.parts:"));
}

/** The platform and access modules on a fresh database and a fresh in-memory realm. */
async function withRealm(body: (platform: App, realm: FakeRealm) => Promise<void>): Promise<void> {
  const db = await TempDb.create();
  if (db === null) return;
  const realm = fakeRealm();
  try {
    const config = Config.default();
    config.keycloak = { url: realm.url };
    const platform = await app(db.url, [identitySpec()], config);
    try {
      await realm.use(platform.state);
      await body(platform, realm);
    } finally {
      await platform.close();
    }
  } finally {
    realm.stop();
    await db.drop();
  }
}

describe("config API roles (PostgreSQL, in-memory Keycloak)", () => {
  test("an_archive_keeps_the_roles_and_grants_and_only_a_purge_takes_them", () =>
    withRealm(async (platform, realm) => {
      const admin = user(["admin"]);
      await platform.ok(admin, "POST", API, { slug: "parts", spec: partsSpec() });
      expect(partsRoles(realm)).toEqual(LEVELS);
      expect(await platform.status(admin, "POST", "/api/v1/access/roles", EDITORS)).toBe(201);
      expect(realm.composites(EDITORS.name)).toEqual(EDITORS.permissions);
      // Archive: the records go, the roles and the grant stay, in Keycloak and in Access.
      expect(await platform.status(admin, "DELETE", `${API}/parts`)).toBe(204);
      expect(await platform.status(admin, "GET", "/api/v1/x/parts")).toBe(404);
      expect(partsRoles(realm)).toEqual(LEVELS);
      expect(realm.composites(EDITORS.name)).toEqual(EDITORS.permissions);
      expect(realm.composites("admin")).toContain("x.parts:admin");
      expect(await catalogued(platform)).toEqual(LEVELS);
      expect(await editors(platform)).toEqual(EDITORS.permissions);
      // A start keeps an archived API's roles too.
      await sync(platform.state);
      expect(partsRoles(realm)).toEqual(LEVELS);
      expect(realm.composites(EDITORS.name)).toEqual(EDITORS.permissions);
      // Restore: a save finds the grant as it was.
      const restored: Value = await platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() });
      expect(restored.api.status).toBe("live");
      expect(realm.composites(EDITORS.name)).toEqual(EDITORS.permissions);
      expect(await editors(platform)).toEqual(EDITORS.permissions);
      // Purge: the roles go, and every grant of them; a start leaves them gone.
      expect(await platform.status(admin, "DELETE", `${API}/parts?mode=purge`)).toBe(204);
      expect(partsRoles(realm)).toEqual([]);
      expect(realm.composites(EDITORS.name)).toEqual([]);
      expect(await catalogued(platform)).toEqual([]);
      await sync(platform.state);
      expect(partsRoles(realm)).toEqual([]);
      expect(await catalogued(platform)).toEqual([]);
    }));

  test("a_plain_update_asks_keycloak_nothing_and_a_create_or_restore_registers_the_roles", () =>
    withRealm(async (platform, realm) => {
      const admin = user(["admin"]);
      /** The admin calls `step` makes to the realm. */
      const callsOf = async (step: () => Promise<unknown>): Promise<number> => {
        const before = realm.calls();
        await step();
        return realm.calls() - before;
      };
      const create = await callsOf(() => platform.ok(admin, "POST", API, { slug: "parts", spec: partsSpec() }));
      expect(create).toBeGreaterThan(0);
      expect(partsRoles(realm)).toEqual(LEVELS);
      // Updates of a live API whose roles this server made: no call at all.
      expect(await callsOf(() => platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() }))).toBe(0);
      const noted = { spec: partsSpec(), note: "again", revision: 2 };
      expect(await callsOf(() => platform.ok(admin, "PUT", `${API}/parts`, noted))).toBe(0);
      expect(partsRoles(realm)).toEqual(LEVELS);
      // The save that restores an archived API registers its roles again.
      expect(await callsOf(() => platform.status(admin, "DELETE", `${API}/parts`))).toBe(0);
      const restore = await callsOf(() => platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() }));
      expect(restore).toBeGreaterThan(0);
      expect(await callsOf(() => platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() }))).toBe(0);
      // A create while Keycloak fails still saves; the next update registers the roles, and the one after is free.
      await platform.status(admin, "DELETE", `${API}/parts?mode=purge`);
      expect(partsRoles(realm)).toEqual([]);
      realm.down(true);
      expect(await platform.status(admin, "POST", API, { slug: "parts", spec: partsSpec() })).toBe(201);
      realm.down(false);
      expect(partsRoles(realm)).toEqual([]);
      // One call less than the first create.
      // That create also read the realm's roles once, to start the record of Member and Guest defaults.
      // A config API has no defaults to give.
      expect(await callsOf(() => platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() }))).toBe(create - 1);
      expect(partsRoles(realm)).toEqual(LEVELS);
      expect(realm.composites("admin")).toContain("x.parts:admin");
      expect(await callsOf(() => platform.ok(admin, "PUT", `${API}/parts`, { spec: partsSpec() }))).toBe(0);
    }));
});
