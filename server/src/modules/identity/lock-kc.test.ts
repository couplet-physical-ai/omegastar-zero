// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set; skipped otherwise.

import { expect, test } from "bun:test";

import { Config, OmzError, Secret, settings } from "../../core/index.ts";
import { bootstrap, configureGoogle } from "./bootstrap.ts";
import { GOOGLE_ONLY_FLOW } from "./google_only.ts";
import { spec } from "./index.ts";
import { Keycloak, REALM_SETTING } from "./kc.ts";
import { applyLockToKeycloak } from "./lock-kc.ts";
import { people, stateWith, TempDb } from "./testing.ts";

const REALM = `dev-lock-${process.pid}`;

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

test("the lock sends the browser flow to Google and leaves the domain check to the server, and off undoes it", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  const sql = state.db().sql;
  await settings.set(sql, REALM_SETTING, REALM);
  const master = await Keycloak.master(state, REALM);
  try {
    await bootstrap(state);
    const kc = await Keycloak.new(state);
    const shown = async (): Promise<[unknown, unknown]> => {
      const realm = await kc.getJson(kc.url([]), "realm", record);
      const idp = await kc.getJson(kc.url(["identity-provider", "instances", "google"]), "identity provider", record);
      return [realm["browserFlow"], record(idp["config"])["hostedDomain"]];
    };
    // Without Google sign-in the lock cannot go on; off has nothing to undo.
    const refused = await applyLockToKeycloak(state, { enabled: true, domains: ["example.com"] }).catch((e: unknown) => e);
    expect(refused instanceof OmzError ? [refused.kind, refused.status()] : refused).toEqual(["conflict", 409]);
    await applyLockToKeycloak(state, { enabled: false, domains: [] });

    await configureGoogle(state, { client_id: "id.apps.example.com", client_secret: new Secret("s") });
    // An earlier lock set Keycloak's own hosted-domain check, which answers a wrong domain with a Keycloak page:
    // the lock removes it, and the server checks the domain itself.
    const idpUrl = kc.url(["identity-provider", "instances", "google"]);
    const idp = await kc.getJson(idpUrl, "identity provider", record);
    await kc.send(kc.request("PUT", idpUrl).json({ ...idp, config: { ...record(idp["config"]), hostedDomain: "example.com" } }), "identity provider");
    await applyLockToKeycloak(state, { enabled: true, domains: ["example.com", "example.org"] });
    expect(await shown()).toEqual([GOOGLE_ONLY_FLOW, undefined]);
    const flow = kc.url(["authentication", "flows", GOOGLE_ONLY_FLOW, "executions"]);
    const steps = (await kc.getJson(flow, "authentication flow", (v) => (Array.isArray(v) ? v : []))).map(record);
    expect(steps.map((s) => [s["providerId"], s["requirement"]])).toEqual([
      ["auth-cookie", "ALTERNATIVE"],
      ["identity-provider-redirector", "ALTERNATIVE"],
    ]);
    const configId = String(steps[1]?.["authenticationConfig"]);
    const redirect = await kc.getJson(kc.url(["authentication", "config", configId]), "authentication flow", record);
    expect(record(redirect["config"])["defaultProvider"]).toBe("google");
    // Again: the same state.
    await applyLockToKeycloak(state, { enabled: true, domains: ["example.com", "example.org"] });
    expect(await shown()).toEqual([GOOGLE_ONLY_FLOW, undefined]);

    await applyLockToKeycloak(state, { enabled: false, domains: [] });
    expect(await shown()).toEqual(["browser", undefined]);
    await applyLockToKeycloak(state, { enabled: false, domains: [] });
    expect(await shown()).toEqual(["browser", undefined]);
  } finally {
    await master.send(master.request("DELETE", master.url([])), "realm").catch(() => undefined);
  }
}, 120_000);
