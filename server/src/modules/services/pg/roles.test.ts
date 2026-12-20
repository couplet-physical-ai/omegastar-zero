// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set; otherwise it returns early.
// Each test makes the realm `dev-services-roles-<pid>` and deletes it at the end.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import { AppState, Config, Db, OmzError, Secret, settings } from "../../../core/index.ts";
import { bootstrap, kc, spec as identitySpec } from "../../identity/index.ts";
import { spec as platformSpec } from "../../platform/index.ts";
import * as install from "../install.ts";
import { registerInstalled, spec as servicesSpec } from "../index.ts";
import * as store from "../store.ts";
import { authenticate, manifest, TempDb } from "./harness.ts";

const REALM = `dev-services-roles-${process.pid}`;

function keycloak(): Config["keycloak"] | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  return { url, adminUser: user, adminPassword: new Secret(password) };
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

/** Takes `names` out of `role`'s composites, as v0.2.5's restart did. */
async function strip(state: AppState, role: string, names: string[]): Promise<void> {
  const client = await kc.Keycloak.new(state);
  const url = client.url(["roles", role, "composites"]);
  const reps = await client.getJson<unknown[]>(url, "role");
  const doomed = reps.filter((rep: unknown) => {
    const name = typeof rep === "object" && rep !== null ? (rep as Record<string, unknown>)["name"] : undefined;
    return typeof name === "string" && names.includes(name);
  });
  expect(doomed.length).toBe(names.length);
  await client.send(client.request("DELETE", url).json(doomed), "role");
}

/** The names of the roles `role` holds directly. */
async function composites(state: AppState, role: string): Promise<string[]> {
  const client = await kc.Keycloak.new(state);
  const reps = await client.getJson<unknown[]>(client.url(["roles", role, "composites"]), "role");
  return reps
    .flatMap((rep: unknown) => {
      const name = typeof rep === "object" && rep !== null ? (rep as Record<string, unknown>)["name"] : undefined;
      return typeof name === "string" ? [name] : [];
    })
    .toSorted();
}

/** The grants of member, admin, `notify:admin` and `zzhello:admin`. */
async function grants(state: AppState): Promise<Record<string, string[]>> {
  const held: Record<string, string[]> = {};
  for (const role of ["member", "admin", "notify:admin", "zzhello:admin"]) held[role] = await composites(state, role);
  return held;
}

/**
 * Runs `body` on the access, services and platform modules with a fresh database and realm.
 * Before it, the first start's bootstrap runs and `zzhello` is installed.
 * Its manifest grants `zzhello:read` to members.
 * The binary does not exist, so the deploy fails after the install registered the module's roles.
 */
async function withInstalled(body: (state: AppState) => Promise<void>): Promise<void> {
  const live = keycloak();
  if (live === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using temp = await TempDb.create();
  if (temp === null) return;
  const data = mkdtempSync(join(tmpdir(), "omz-services-roles-"));
  temp.onDrop(() => rmSync(data, { recursive: true, force: true }));
  const config = Config.default();
  config.keycloak = live;
  config.dataDir = data;
  const state = new AppState(config, [identitySpec(), servicesSpec(), platformSpec()], authenticate);
  await state.attachDb(await Db.connect(temp.url));
  temp.onDrop(() => state.db().close());
  await settings.set(state.db().pool(), kc.REALM_SETTING, REALM);
  await dropRealm(state);
  temp.onDrop(() => dropRealm(state));
  await bootstrap(state);
  const hello = manifest("zzhello", { roles: { member: ["zzhello:read"] } });
  await install.install(state, { manifest: structuredClone(hello), source: null }).catch(() => undefined);
  expect(store.rowStatus(await store.get(state.db().pool(), "zzhello"))).toBe("failed");
  const made = await grants(state);
  expect(made["member"]).toContain("zzhello:read");
  expect(made["admin"]).toContain("zzhello:admin");
  expect(made["notify:admin"]).toContain("notify:send");
  expect(made["zzhello:admin"]).toEqual(["zzhello:greet", "zzhello:read", "zzhello:write"]);
  await body(state);
}

describe("service module roles (PostgreSQL and Keycloak)", () => {
  test("a_restart_keeps_the_grants_an_install_made", async () => {
    await withInstalled(async (state) => {
      const made = await grants(state);
      // Every later start runs the bootstrap again (setup's `bringUp`); the install's grants stay.
      await bootstrap(state);
      expect(await grants(state)).toEqual(made);
    });
  }, 60_000);

  test("grants_v0_2_5_dropped_at_restart_come_back_at_start", async () => {
    await withInstalled(async (state) => {
      const made = await grants(state);
      // A server upgraded from v0.2.5, whose restarts took these away.
      await strip(state, "member", ["zzhello:read"]);
      await strip(state, "admin", ["zzhello:admin"]);
      await strip(state, "notify:admin", ["notify:send"]);
      // The first v0.3.0 start: the bootstrap, then the services module's start.
      await bootstrap(state);
      await registerInstalled(state);
      expect(await grants(state)).toEqual(made);
      // Every later start finds them in place and changes nothing.
      await bootstrap(state);
      await registerInstalled(state);
      expect(await grants(state)).toEqual(made);
    });
  }, 60_000);
});
