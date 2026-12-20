/**
 * Drive's sign-in setup in Keycloak.
 *
 * - `omz-drive`: a confidential client whose service account is Drive itself in the engine (it holds `drive:admin`).
 *   It cannot act as anyone in Keycloak: the server reaches the engine as a person with an app token the engine's
 *   own admin command makes (`accounts.ts`). Keycloak runs with its default features; Drive needs no flag.
 * - `OpenCloudDesktop`, `OpenCloudAndroid`, `OpenCloudIOS`: the public clients the vendor's sync apps sign in with.
 * - Every client sends the person's realm roles in a `roles` claim and their groups in `groups`. The engine maps
 *   `drive:admin`, `drive:write` and `drive:read` to its own roles (`engine.ts`, `roleMapping`). So OMZ's
 *   permissions decide what a person is in the engine, and no engine role shows among OMZ's permissions.
 */

import { z } from "zod";

import { type AppState, logger, settings } from "../../core/index.ts";
import { Keycloak, kc as keycloak, registerModule, announce, forgetUser, forgetUsers, type ModuleAccess } from "../identity/index.ts";
import { setComposites } from "../identity/bootstrap.ts";
import { ID, SHARE_PUBLIC } from "./model.ts";

const log = logger("omz_drive::sso");

export const CLIENT_ID = "omz-drive";
export const SYNC_CLIENTS = [
  { clientId: "OpenCloudDesktop", redirectUris: ["http://127.0.0.1:*", "http://localhost:*", "http://127.0.0.1", "http://localhost"] },
  { clientId: "OpenCloudAndroid", redirectUris: ["oc://android.opencloud.eu"] },
  { clientId: "OpenCloudIOS", redirectUris: ["oc://ios.opencloud.eu"] },
] as const;

/** Roles an earlier build of Drive made; they are not OMZ permissions and go when found. */
const OLD_ROLES = ["opencloudAdmin", "opencloudUser", "opencloudGuest"];

/** Drive's permissions beyond the three levels: public links, which members get by default. */
export function access(): ModuleAccess {
  return { id: ID, permissions: { [SHARE_PUBLIC]: "Make public links to files and folders" }, defaults: { member: [SHARE_PUBLIC] } };
}

export function rolesMapper(): Record<string, unknown> {
  return {
    name: "roles",
    protocol: "openid-connect",
    protocolMapper: "oidc-usermodel-realm-role-mapper",
    consentRequired: false,
    config: {
      "access.token.claim": "true",
      "id.token.claim": "true",
      "userinfo.token.claim": "true",
      "introspection.token.claim": "true",
      "claim.name": "roles",
      "jsonType.label": "String",
      multivalued: "true",
    },
  };
}

export function groupsMapper(): Record<string, unknown> {
  return {
    name: "groups",
    protocol: "openid-connect",
    protocolMapper: "oidc-group-membership-mapper",
    consentRequired: false,
    config: {
      "access.token.claim": "true",
      "id.token.claim": "true",
      "userinfo.token.claim": "true",
      "introspection.token.claim": "true",
      "claim.name": "groups",
      "full.path": "false",
    },
  };
}

/** The confidential client the server acts through. */
export function serverClient(secret: string): Record<string, unknown> {
  return {
    clientId: CLIENT_ID,
    name: "Drive",
    enabled: true,
    protocol: "openid-connect",
    publicClient: false,
    clientAuthenticatorType: "client-secret",
    secret,
    standardFlowEnabled: false,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: true,
    protocolMappers: [rolesMapper(), groupsMapper()],
  };
}

/** A sync app's public client. */
export function syncClient(clientId: string, redirectUris: readonly string[], syncUrl: string): Record<string, unknown> {
  return {
    clientId,
    name: clientId,
    enabled: true,
    protocol: "openid-connect",
    publicClient: true,
    standardFlowEnabled: true,
    implicitFlowEnabled: false,
    directAccessGrantsEnabled: false,
    serviceAccountsEnabled: false,
    redirectUris: [...redirectUris],
    webOrigins: [syncUrl.replace(/\/+$/u, "")],
    attributes: { "pkce.code.challenge.method": "S256", "post.logout.redirect.uris": "+" },
    protocolMappers: [rolesMapper(), groupsMapper()],
  };
}

async function clientUuid(kc: Keycloak, clientId: string): Promise<string | null> {
  const url = kc.url(["clients"]);
  url.searchParams.append("clientId", clientId);
  const found = await kc.getJson<{ id?: string }[]>(url, "client");
  return found[0]?.id ?? null;
}

/** Creates or replaces a client, keeping its id; answers the id. */
async function putClient(kc: Keycloak, rep: Record<string, unknown>): Promise<string> {
  const clientId = String(rep["clientId"]);
  const existing = await clientUuid(kc, clientId);
  if (existing !== null) {
    await kc.send(kc.request("PUT", kc.url(["clients", existing])).json(rep), "client");
    const mappers = await kc.getJson<{ name?: string }[]>(kc.url(["clients", existing, "protocol-mappers", "models"]), "client");
    for (const mapper of [rolesMapper(), groupsMapper()]) {
      if (!mappers.some((m) => m.name === mapper["name"])) {
        await kc.send(kc.request("POST", kc.url(["clients", existing, "protocol-mappers", "models"])).json(mapper), "client");
      }
    }
    return existing;
  }
  const response = await kc.send(kc.request("POST", kc.url(["clients"])).json(rep), "client");
  return keycloak.idFromLocation(response.headers.get("location") ?? undefined);
}

/** Realm role representations by name, for composites. */
async function rolesByName(kc: Keycloak): Promise<Map<string, unknown>> {
  const url = kc.url(["roles"]);
  url.searchParams.append("briefRepresentation", "true");
  url.searchParams.append("max", "10000");
  const reps = await kc.getJson<{ id?: string; name?: string }[]>(url, "role");
  const out = new Map<string, unknown>();
  for (const rep of reps) if (rep.name !== undefined) out.set(rep.name, { id: rep.id ?? null, name: rep.name });
  return out;
}

/** Takes away roles an earlier build made (`OLD_ROLES`); answers the realm's roles. */
async function dropOldRoles(kc: Keycloak): Promise<Map<string, unknown>> {
  let byName = await rolesByName(kc);
  const old = OLD_ROLES.filter((role) => byName.has(role));
  try {
    for (const role of old) await kc.send(kc.request("DELETE", kc.url(["roles", role])), "role");
  } finally {
    if (old.length > 0) forgetUsers();
  }
  if (old.length > 0) byName = await rolesByName(kc);
  return byName;
}

/**
 * The service account of `omz-drive` holds `drive:admin`, which the engine takes as its admin, and a name. The engine
 * makes an account from the token's `name` claim and refuses a token without one.
 */
async function systemRole(kc: Keycloak, client: string, byName: Map<string, unknown>): Promise<void> {
  const user = await kc.getJson<Record<string, unknown> & { id?: string }>(kc.url(["clients", client, "service-account-user"]), "client");
  if (user.id === undefined) return;
  if (user["firstName"] !== "Drive" || user["lastName"] !== "System") {
    await kc.send(kc.request("PUT", kc.url(["users", user.id])).json({ ...user, firstName: "Drive", lastName: "System" }), "user");
  }
  const admin = byName.get("drive:admin");
  if (admin !== undefined) {
    await kc.send(kc.request("POST", kc.url(["users", user.id, "role-mappings", "realm"])).json([admin]), "role");
  }
}

/** Sets up every client, role and permission Drive needs; can run any number of times. */
export async function ensure(state: AppState, secret: string, syncUrl: string): Promise<void> {
  const kc = await Keycloak.new(state);
  const byName = await dropOldRoles(kc);
  const client = await putClient(kc, serverClient(secret));
  await systemRole(kc, client, byName);
  for (const app of SYNC_CLIENTS) await putClient(kc, syncClient(app.clientId, app.redirectUris, syncUrl));
  log.info("Drive's sign-in clients are set");
}

/** Removes Drive's clients. `roles` also removes roles an earlier build made. */
export async function remove(state: AppState, roles: boolean): Promise<void> {
  const kc = await Keycloak.new(state);
  for (const clientId of [CLIENT_ID, ...SYNC_CLIENTS.map((c) => c.clientId)]) {
    const id = await clientUuid(kc, clientId);
    if (id !== null) await kc.send(kc.request("DELETE", kc.url(["clients", id])), "client");
  }
  if (roles) await dropOldRoles(kc).catch(() => undefined);
}

/**
 * Puts Drive's own permissions (`drive:share_public`) in the catalog. The server does this when Drive starts,
 * before the database or setup, as the ERP does: `whoami` and `/api/me` list them from the first request.
 */
export function announceAccess(): void {
  announce(access());
}

/** Members get Drive once: a server set up before Drive existed has no Drive roles in `member`. */
const GRANTED_SETTING = "drive.member_granted";
const MEMBER_GRANTS = ["drive:read", "drive:write", SHARE_PUBLIC];

/**
 * Creates Drive's roles and puts `drive:share_public` in the catalog on every start; the first time, also gives
 * members Drive. An admin who takes a grant away later keeps it that way.
 */
export async function registerAccess(state: AppState): Promise<void> {
  announceAccess();
  await registerModule(state, access());
  const sql = state.db().sql;
  if ((await settings.get(sql, GRANTED_SETTING, z.boolean())) === true) return;
  const kc = await Keycloak.new(state);
  const byName = await rolesByName(kc);
  const grants = MEMBER_GRANTS.filter((role) => byName.has(role));
  if (byName.has("member") && grants.length > 0) await setComposites(kc, "member", grants, byName, "keep");
  await settings.set(sql, GRANTED_SETTING, true);
}

/** Turns a person's Keycloak account off, as the hand-over does before People deletes it. */
export async function disablePerson(state: AppState, person: string): Promise<void> {
  const kc = await Keycloak.new(state);
  try {
    await kc.setEnabled(person, "No");
  } finally {
    // Their next request is refused, while the hand-over is still moving their files.
    forgetUser(person);
  }
}
