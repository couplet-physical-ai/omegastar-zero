//! The Google-only sign-in lock in Keycloak, through the admin API (no restart).
//! On: the realm's browser flow goes straight to Google.
//! Which accounts get in is the server's rule:
//! a verified email in an allowed domain, checked at the end of every sign-in.
//! So a refused account sees the server's bare page.
//!
//! Keycloak's own `hostedDomain` check is not used: it answers a wrong domain with a Keycloak error page.
//! Keycloak shows no page of its own: the first sign-in makes or links the account,
//! and the realm's required actions (such as changing a temporary password) are off.
//! Keycloak keeps Google's own token of each sign-in, and every account may read its own.
//! The server's check reads Google's claims from it, since Keycloak's token says only what Keycloak trusts.
//! Off: all of it is undone.

import { z } from "zod";

import { OmzError, settings, sortKeys } from "../../core/index.ts";
import type { AppState } from "../../core/index.ts";
import { ensureFirstLoginFlow, FIRST_LOGIN_FLOW } from "./first_login.ts";
import { browserFlow, disableGoogleOnly, enableGoogleOnly, GOOGLE_ONLY_FLOW, STANDARD_FLOW } from "./google_only.ts";
import { Keycloak } from "./kc.ts";
import type { Lock } from "./lock.ts";

/// The identity provider alias of Google sign-in.
const GOOGLE = "google";
/// Settings key of the browser flow the realm used before the lock, bound again when it goes off.
export const PREVIOUS_FLOW_SETTING = "access.google_lock_previous_flow";
/// Settings key of Google's first-login flow and email trust before the lock, given back when it goes off.
export const PREVIOUS_FIRST_LOGIN_SETTING = "access.google_lock_previous_first_login";
const PreviousFirstLogin = z.object({ alias: z.string().nullable(), trustEmail: z.boolean() });
/// Settings key of the realm's required actions that the lock turned off, turned on again when it goes off.
export const PREVIOUS_REQUIRED_ACTIONS_SETTING = "access.google_lock_previous_required_actions";

/// Settings key of whether Keycloak kept Google's tokens before the lock: `false` when the lock turned that on.
export const PREVIOUS_STORE_TOKEN_SETTING = "access.google_lock_previous_store_token";
/// Settings key that says the lock gave every account the broker's `read-token` role, taken back when it goes off.
export const READ_TOKEN_ADDED_SETTING = "access.google_lock_read_token_added";

/// Turns on or off Keycloak keeping Google's token of each sign-in, keeping the rest of the provider.
/// Answers whether it was on before.
async function storeToken(kc: Keycloak, value: boolean): Promise<boolean> {
  const url = kc.url(["identity-provider", "instances", GOOGLE]);
  const rep = await kc.getJson(url, "identity provider", record);
  const before = rep["storeToken"] === true;
  if (before === value) return before;
  await kc.send(kc.request("PUT", url).json(sortKeys({ ...rep, storeToken: value } as Parameters<typeof sortKeys>[0])), "identity provider");
  return before;
}

/// The realm's default role (every account holds it) and the broker's `read-token` role.
async function readTokenRoles(kc: Keycloak): Promise<{ defaults: string; readToken: Record<string, unknown> }> {
  const realm = await kc.getJson(kc.url([]), "realm", record);
  const defaults = record(realm["defaultRole"])["id"];
  if (typeof defaults !== "string") throw OmzError.upstream("keycloak", new Error("the realm has no default role"));
  const clients = kc.url(["clients"]);
  clients.searchParams.set("clientId", "broker");
  const brokers = await kc.getJson(clients, "client", (value) => (Array.isArray(value) ? value.map(record) : []));
  const broker = brokers[0]?.["id"];
  if (typeof broker !== "string") throw OmzError.upstream("keycloak", new Error("the realm has no broker client"));
  const readToken = await kc.getJson(kc.url(["clients", broker, "roles", "read-token"]), "role", record);
  return { defaults, readToken };
}

/// Whether every account may read its own Google token: `read-token` is part of the realm's default role.
async function readTokenGranted(kc: Keycloak, roles: { defaults: string; readToken: Record<string, unknown> }): Promise<boolean> {
  const composites = await kc.getJson(kc.url(["roles-by-id", roles.defaults, "composites"]), "role", (value) =>
    Array.isArray(value) ? value.map(record) : [],
  );
  return composites.some((one) => one["id"] === roles.readToken["id"]);
}

/// Keycloak keeps Google's token of each sign-in, and every account may read its own.
/// The server checks Google's claims in it. What was already so before the lock stays so when the lock goes off.
async function keepGoogleTokens(kc: Keycloak, sql: Parameters<typeof settings.get>[0]): Promise<void> {
  if (!(await storeToken(kc, true))) await settings.set(sql, PREVIOUS_STORE_TOKEN_SETTING, false);
  const roles = await readTokenRoles(kc);
  if (await readTokenGranted(kc, roles)) return;
  // Recorded before the change, so a failure part way still takes it back later.
  await settings.set(sql, READ_TOKEN_ADDED_SETTING, true);
  const url = kc.url(["roles-by-id", roles.defaults, "composites"]);
  await kc.send(kc.request("POST", url).json([roles.readToken]), "role");
}

/// Keycloak keeps Google's token of each sign-in, and every account may read its own, before the lock is on.
/// So the test sign-in that turning the lock on needs is checked on Google's claims too. Lock off undoes it.
export async function keepGoogleTokensFor(state: AppState): Promise<void> {
  await keepGoogleTokens(await Keycloak.new(state), state.db().sql);
}

/// Undoes [`keepGoogleTokens`]: only what the lock turned on goes off.
async function releaseGoogleTokens(kc: Keycloak, sql: Parameters<typeof settings.get>[0]): Promise<void> {
  if ((await settings.get(sql, READ_TOKEN_ADDED_SETTING, z.boolean())) === true) {
    const roles = await readTokenRoles(kc);
    if (await readTokenGranted(kc, roles)) {
      const url = kc.url(["roles-by-id", roles.defaults, "composites"]);
      await kc.send(kc.request("DELETE", url).json([roles.readToken]), "role");
    }
    await settings.set(sql, READ_TOKEN_ADDED_SETTING, false);
  }
  if ((await settings.get(sql, PREVIOUS_STORE_TOKEN_SETTING, z.boolean().nullable())) === false) {
    await storeToken(kc, false);
    await settings.set(sql, PREVIOUS_STORE_TOKEN_SETTING, null);
  }
}

/// The realm's required actions, each as Keycloak describes it.
async function requiredActions(kc: Keycloak): Promise<Record<string, unknown>[]> {
  const all = await kc.getJson(kc.url(["authentication", "required-actions"]), "required action", (value) =>
    Array.isArray(value) ? value.map(record) : [],
  );
  return all.filter((one) => typeof one["alias"] === "string");
}

/// Turns one required action on or off, keeping the rest of it.
async function setRequiredAction(kc: Keycloak, action: Record<string, unknown>, enabled: boolean): Promise<void> {
  if (action["enabled"] === enabled) return;
  const url = kc.url(["authentication", "required-actions", String(action["alias"])]);
  const body = sortKeys({ ...action, enabled } as Parameters<typeof sortKeys>[0]);
  await kc.send(kc.request("PUT", url).json(body), "required action");
}

/// Turns off every required action, which would show a Keycloak page, and remembers which were on.
async function holdRequiredActions(kc: Keycloak, sql: Parameters<typeof settings.get>[0]): Promise<void> {
  const on = (await requiredActions(kc)).filter((one) => one["enabled"] === true);
  if (on.length === 0) return;
  const held = (await settings.get(sql, PREVIOUS_REQUIRED_ACTIONS_SETTING, z.array(z.string()))) ?? [];
  const aliases = [...new Set([...held, ...on.map((one) => String(one["alias"]))])];
  // Saved before any change, so a failure part way still turns them all on again later.
  await settings.set(sql, PREVIOUS_REQUIRED_ACTIONS_SETTING, aliases);
  for (const action of on) await setRequiredAction(kc, action, false);
}

/// Turns on again the required actions the lock turned off.
async function releaseRequiredActions(kc: Keycloak, sql: Parameters<typeof settings.get>[0]): Promise<void> {
  const held = (await settings.get(sql, PREVIOUS_REQUIRED_ACTIONS_SETTING, z.array(z.string()))) ?? [];
  if (held.length === 0) return;
  for (const action of await requiredActions(kc)) {
    if (held.includes(String(action["alias"]))) await setRequiredAction(kc, action, true);
  }
  await settings.set(sql, PREVIOUS_REQUIRED_ACTIONS_SETTING, []);
}

/// Google's first-login flow and whether Keycloak trusts its email, or `undefined` without a Google provider.
async function firstLogin(kc: Keycloak): Promise<z.output<typeof PreviousFirstLogin> | undefined> {
  try {
    const rep = await kc.getJson(kc.url(["identity-provider", "instances", GOOGLE]), "identity provider", record);
    const alias = rep["firstBrokerLoginFlowAlias"];
    return { alias: typeof alias === "string" ? alias : null, trustEmail: rep["trustEmail"] === true };
  } catch (error) {
    if (error instanceof OmzError && error.kind === "not_found") return undefined;
    throw error;
  }
}

/// Sets Google's first-login flow and email trust, keeping the rest of the provider.
async function setFirstLogin(kc: Keycloak, alias: string | null, trustEmail: boolean): Promise<void> {
  const url = kc.url(["identity-provider", "instances", GOOGLE]);
  const rep = await kc.getJson(url, "identity provider", record);
  if (rep["firstBrokerLoginFlowAlias"] === alias && rep["trustEmail"] === trustEmail) return;
  const next: Record<string, unknown> = { ...rep, trustEmail };
  if (alias === null) delete next["firstBrokerLoginFlowAlias"];
  else next["firstBrokerLoginFlowAlias"] = alias;
  await kc.send(kc.request("PUT", url).json(sortKeys(next as Parameters<typeof sortKeys>[0])), "identity provider");
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/// Removes Google's `hostedDomain` (an earlier lock set it), keeping the rest of the provider.
/// With `required`, a missing Google identity provider is refused: the lock cannot be on without it.
async function clearHostedDomain(kc: Keycloak, required: boolean): Promise<void> {
  const url = kc.url(["identity-provider", "instances", GOOGLE]);
  let rep: Record<string, unknown>;
  try {
    rep = await kc.getJson(url, "identity provider", record);
  } catch (error) {
    if (!(error instanceof OmzError && error.kind === "not_found")) throw error;
    if (!required) return;
    throw OmzError.conflict("google_not_configured", "Google sign-in is not set up, so sign-in cannot be limited to Google");
  }
  const config = { ...record(rep["config"]) };
  if (!("hostedDomain" in config)) return;
  delete config["hostedDomain"];
  const body = sortKeys({ ...rep, config } as Parameters<typeof sortKeys>[0]);
  await kc.send(kc.request("PUT", url).json(body), "identity provider");
}

/// Applies `lock` to Keycloak; running it again changes nothing.
export async function applyLockToKeycloak(state: AppState, lock: Lock): Promise<void> {
  const kc = await Keycloak.new(state);
  const sql = state.db().sql;
  if (lock.enabled) {
    await clearHostedDomain(kc, true);
    const bound = await browserFlow(kc);
    if (bound !== undefined && bound !== GOOGLE_ONLY_FLOW) await settings.set(sql, PREVIOUS_FLOW_SETTING, bound);
    await enableGoogleOnly(kc);
    // The first Google sign-in shows no Keycloak page: a new person gets an account, a known email is linked.
    await ensureFirstLoginFlow(kc);
    const before = await firstLogin(kc);
    if (before !== undefined && before.alias !== FIRST_LOGIN_FLOW) await settings.set(sql, PREVIOUS_FIRST_LOGIN_SETTING, before);
    await setFirstLogin(kc, FIRST_LOGIN_FLOW, true);
    // A person with a pending action, such as a temporary password from an admin reset, gets no Keycloak page.
    await holdRequiredActions(kc, sql);
    await keepGoogleTokens(kc, sql);
    return;
  }
  await releaseRequiredActions(kc, sql);
  await releaseGoogleTokens(kc, sql);
  const now = await firstLogin(kc);
  if (now !== undefined && now.alias === FIRST_LOGIN_FLOW) {
    const before = (await settings.get(sql, PREVIOUS_FIRST_LOGIN_SETTING, PreviousFirstLogin)) ?? { alias: null, trustEmail: now.trustEmail };
    await setFirstLogin(kc, before.alias, before.trustEmail);
  }
  const previous = (await settings.get(sql, PREVIOUS_FLOW_SETTING, z.string())) ?? STANDARD_FLOW;
  if ((await browserFlow(kc)) === GOOGLE_ONLY_FLOW) await disableGoogleOnly(kc, previous);
  await clearHostedDomain(kc, false);
}
