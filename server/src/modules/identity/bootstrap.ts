// Realm bootstrap: the realm, its roles, the server's client, the user profile and the group roots,
// plus the public URL, passkey policy and Google sign-in that follow it.

import { z } from "zod";

import { F64, OmzError, settings, sortKeys } from "../../core/index.ts";
import type { AppState, Executor, Secret } from "../../core/index.ts";

import { differences } from "./access.ts";
import { catalogOf, forgetUsers } from "./auth.ts";
import { CLIENT_ID, Keycloak, SECONDARY_EMAILS, SECRET_SETTING, realmName } from "./kc.ts";
import { readLock } from "./lock.ts";
import { defaultsGiven, recordDefaults } from "./role-defaults.ts";
import { applyLockToKeycloak } from "./lock-kc.ts";
import { randomToken } from "./token.ts";

/// Settings key of the URL browsers reach the server at, such as `https://work.example.com`.
export const PUBLIC_URL_SETTING = "access.public_url";
export const GOOGLE_SETTING = "access.google";
/// Settings key of the relying party id Keycloak's passkeys use, the server's domain; null without one.
export const PASSKEY_SETTING = "access.passkey_rp_id";
/// Realm role attribute that marks roles made through the Access API.
export const CUSTOM_ATTRIBUTE = "omz_custom";
export const BUILTIN_ROLES: readonly string[] = ["admin", "member", "guest"];
export const CALLBACK_PATH = "/api/auth/callback";
const MEMBER_ROLES: readonly string[] = [
  "people:read",
  "chat:read",
  "chat:write",
  "passwords:read",
  "passwords:write",
  "docs:read",
  "docs:write",
  "connections:read",
  "notify:read",
  "notify:write",
  "meet:read",
  "meet:write",
  "tasks:read",
  "tasks:write",
  "sign:read",
  "sign:write",
  "drive:read",
  "drive:write",
  "expenses:read",
  "expenses:write",
  "crm:read",
  "crm:write",
];
const GUEST_ROLES: readonly string[] = [
  "people:read",
  "chat:read",
  "chat:write",
  "notify:read",
  "notify:write",
];
const GROUP_ROOTS = ["teams", "departments"] as const;
const ADMIN_SCOPE = "kc-admin-api";
const GOOGLE = "google";

type Editors = "Admin" | "AdminAndUser";

/// Custom profile attributes and whether users may edit their own.
const PROFILE: readonly (readonly [string, string, Editors])[] = [
  ["title", "Title", "Admin"],
  ["department", "Department", "Admin"],
  ["manager_id", "Manager", "Admin"],
  ["phone", "Phone", "AdminAndUser"],
  ["location", "Location", "AdminAndUser"],
  ["timezone", "Time zone", "AdminAndUser"],
  ["pronouns", "Pronouns", "AdminAndUser"],
  ["photo_version", "Photo version", "Admin"],
  [SECONDARY_EMAILS, "Other emails", "Admin"],
];

/// Google sign-in through Keycloak's identity brokering.
export interface GoogleSso {
  client_id: string;
  client_secret: Secret;
}

/// A realm role the server keeps, with the roles it includes.
export interface RolePlan {
  name: string;
  composites: string[];
}

/// Whether composites outside the plan stay, as Keycloak's own ones in the default role do.
export type Extra = "keep" | "remove";

type Json = unknown;
type JsonObject = Record<string, Json>;

/// Creates or updates the realm, its roles, the `omz-server` client, the user profile and the group roots.
/// Runs as the master admin from the server config and can run any number of times.
/// Stores the client secret, after which `Keycloak.new` uses the client's service account.
export async function bootstrap(state: AppState): Promise<void> {
  const pool = state.db().sql;
  const pub = await publicUrl(state, pool);
  const kc = await Keycloak.master(state, await realmName(pool));
  await ensureRealm(kc, pub);
  kc.forgetServiceToken();
  const ids = state.modules().map((m) => m.spec.id);
  const given = await defaultsGiven(pool, kc);
  try {
    await ensureRoles(kc, rolePlan(ids), plannedPermissions(ids), new Set(ids.filter((id) => !given.includes(id))));
  } finally {
    // A level a role lost is gone for everyone from the next request.
    forgetUsers();
  }
  await recordDefaults(pool, given, ids);
  const stored = await settings.get<string>(pool, SECRET_SETTING, asString);
  const secret: string = stored !== undefined ? stored : await randomToken("");
  await ensureClient(kc, secret, pub);
  await ensureProfile(kc);
  for (const root of GROUP_ROOTS) {
    await ignoreConflict(kc.createGroup(root, undefined));
  }
  await settings.set(pool, SECRET_SETTING, secret);
  await reconfigure(state);
  await reconcileGoogle(state);
}

/// Points sign-in, token issuers and redirects at `url`, such as `https://work.example.com`,
/// and turns passkeys on for its domain or off for an IP address.
/// Before `bootstrap` it only stores the URL, which bootstrap then applies.
export async function setPublicUrl(state: AppState, url: string): Promise<void> {
  const trimmed = url.replace(/\/+$/, "");
  if (!(trimmed.startsWith("https://") || trimmed.startsWith("http://"))) {
    throw OmzError.badRequest("invalid_url", `${trimmed} is not an http(s) URL`);
  }
  await settings.set(state.db().sql, PUBLIC_URL_SETTING, trimmed);
  await reconfigure(state);
}

/// Applies the current public URL and domain to Keycloak.
/// That is the client's redirect URIs and web origins, the realm's frontend URL,
/// Google sign-in's state, and the passkey policy with the domain as relying party id.
/// Without a domain passkeys are off.
/// Does nothing before `bootstrap`, and can run any number of times.
export async function reconfigure(state: AppState): Promise<void> {
  const pool = state.db().sql;
  if ((await settings.get<string>(pool, SECRET_SETTING, asString)) === undefined) {
    return;
  }
  const pub = await publicUrl(state, pool);
  const kc = await Keycloak.new(state);
  const rp = pub === undefined ? undefined : rpId(pub);
  await kc.send(kc.request("PUT", kc.url([])).json(canonical(passkeyPolicy(rp))), "realm");
  await settings.set(pool, PASSKEY_SETTING, rp ?? null);
  const google = await idpExists(kc);
  await settings.set(pool, GOOGLE_SETTING, google);
  if (pub === undefined) {
    return;
  }
  await updateClient(kc, pub);
  await putFrontendUrl(kc, pub);
  kc.forgetServiceToken();
}

async function updateClient(kc: Keycloak, url: string): Promise<void> {
  const id = await clientUuid(kc);
  if (id === undefined) throw OmzError.notFound("client");
  const clientUrl = kc.url(["clients", id]);
  const client = await kc.getJson<Json>(clientUrl, "client");
  if (isObject(client)) {
    client["rootUrl"] = url;
    client["redirectUris"] = redirectUris(url);
    client["webOrigins"] = webOrigins(url);
  }
  await kc.send(kc.request("PUT", clientUrl).json(canonical(client)), "client");
}

async function idpExists(kc: Keycloak): Promise<boolean> {
  const url = kc.url(["identity-provider", "instances", GOOGLE]);
  try {
    await kc.send(kc.request("GET", url), "identity provider");
    return true;
  } catch (error) {
    if (isKind(error, "not_found")) return false;
    throw error;
  }
}

/// The relying party id of passkeys for a server at `public`: its host when browsers accept passkeys
/// there, a domain name over HTTPS or `localhost`. Browsers refuse passkeys on IP addresses.
export function rpId(pub: string): string | undefined {
  const url = parseUrl(pub);
  if (url === undefined) return undefined;
  const host = domainOf(url);
  if (host === undefined) return undefined;
  return url.protocol === "https:" || host === "localhost" ? host : undefined;
}

/// The WebAuthn passwordless policy: passkeys on with conditional UI for `rpId`, or off without one.
export function passkeyPolicy(rp: string | undefined): JsonObject {
  return {
    webAuthnPolicyPasswordlessRpEntityName: "Omegastar Zero",
    webAuthnPolicyPasswordlessRpId: rp ?? "",
    webAuthnPolicyPasswordlessPasskeysEnabled: rp !== undefined,
    webAuthnPolicyPasswordlessMediation: "conditional",
    webAuthnPolicyPasswordlessResidentKey: "required",
    webAuthnPolicyPasswordlessUserVerificationRequirement: "required",
    webAuthnPolicyPasswordlessAvoidSameAuthenticatorRegister: true,
  };
}

/// The origin of `url`, from which the app calls Keycloak, and `+` for the redirect URIs' own.
export function webOrigins(url: string): string[] {
  const parsed = parseUrl(url);
  const origin = parsed?.origin;
  const out: string[] = [];
  if (origin !== undefined && origin !== "null") out.push(origin);
  out.push("+");
  return out;
}

/// Turns Google sign-in on with `google`'s OAuth client, or off with `undefined`.
/// Keycloak trusts Google's verified email and creates the user on the first sign-in.
/// While the Google-only lock is on, the lock's own settings are applied again after the change.
export async function configureGoogle(state: AppState, google: GoogleSso | undefined): Promise<void> {
  const kc = await Keycloak.new(state);
  const url = kc.url(["identity-provider", "instances", GOOGLE]);
  const enabled = google !== undefined;
  let exists: boolean;
  try {
    await kc.send(kc.request("GET", url), "identity provider");
    exists = true;
  } catch (error) {
    if (!isKind(error, "not_found")) throw error;
    exists = false;
  }
  if (google !== undefined && exists) {
    await kc.send(kc.request("PUT", url).json(canonical(googleRep(google))), "identity provider");
  } else if (google !== undefined) {
    const create = kc.url(["identity-provider", "instances"]);
    await kc.send(kc.request("POST", create).json(canonical(googleRep(google))), "identity provider");
  } else if (exists) {
    await kc.send(kc.request("DELETE", url), "identity provider");
  }
  await settings.set(state.db().sql, GOOGLE_SETTING, enabled);
  if (google !== undefined) await reconcileGoogle(state);
}

/// While the Google-only lock is on, puts the lock's settings back on Google sign-in in Keycloak.
/// Saving Google's credentials, or setting up the realm again, writes the provider as it is without the lock.
export async function reconcileGoogle(state: AppState): Promise<void> {
  const lock = await readLock(state);
  if (lock.enabled) await applyLockToKeycloak(state, lock);
}

/// The stored public URL, else `https://<domain>` when the config names a domain.
export async function publicUrl(state: AppState, pool: Executor): Promise<string | undefined> {
  const stored = await settings.get<string>(pool, PUBLIC_URL_SETTING, asString);
  if (stored !== undefined) return stored;
  const domain: string | null | undefined = state.config().domain;
  return domain === undefined || domain === null ? undefined : `https://${domain}`;
}

async function ensureRealm(kc: Keycloak, pub: string | undefined): Promise<void> {
  try {
    await kc.send(kc.request("GET", kc.url([])), "realm");
  } catch (error) {
    if (!isKind(error, "not_found")) throw error;
    const rep = realmRep(kc.realm(), pub);
    await kc.send(kc.request("POST", kc.realmsUrl()).json(canonical(rep)), "realm");
    return;
  }
  if (pub !== undefined) await putFrontendUrl(kc, pub);
}

async function putFrontendUrl(kc: Keycloak, url: string): Promise<void> {
  const body = { attributes: { frontendUrl: `${url}/kc` } };
  await kc.send(kc.request("PUT", kc.url([])).json(canonical(body)), "realm");
}

export function realmRep(realm: string, pub: string | undefined): JsonObject {
  const rep: JsonObject = {
    realm,
    enabled: true,
    displayName: "Omegastar Zero",
    registrationAllowed: false,
    loginWithEmailAllowed: true,
    registrationEmailAsUsername: true,
    duplicateEmailsAllowed: false,
    resetPasswordAllowed: false,
    rememberMe: true,
    sslRequired: "external",
    bruteForceProtected: true,
    accessTokenLifespan: 900,
    ssoSessionIdleTimeout: 86400,
    ssoSessionMaxLifespan: 2_592_000,
  };
  if (pub !== undefined) {
    rep["attributes"] = { frontendUrl: `${pub}/kc` };
  }
  return rep;
}

/// Permission roles of every module (`admin` includes `write` includes `read`),
/// then `admin` with every module's admin role, `member` and `guest` with their fixed sets.
export function rolePlan(ids: readonly string[]): RolePlan[] {
  const catalog: string[] = catalogOf(ids);
  const pick = (wanted: (p: string) => boolean): string[] => catalog.filter((p) => wanted(p));
  const plan: RolePlan[] = ids.flatMap((id) => {
    const read = `${id}:read`;
    const write = `${id}:write`;
    return [
      { name: read, composites: [] },
      { name: write, composites: [read] },
      { name: `${id}:admin`, composites: [write, read] },
    ];
  });
  const fixed: [string, string[]][] = [
    ["admin", pick((p) => p.endsWith(":admin"))],
    ["member", pick((p) => MEMBER_ROLES.includes(p))],
    ["guest", pick((p) => GUEST_ROLES.includes(p))],
  ];
  for (const [name, composites] of fixed) {
    plan.push({ name, composites });
  }
  return plan;
}

/// The composites [`rolePlan`] decides: the three levels of every built-in module.
/// Bootstrap adds and removes only these on the planned roles.
/// The roles and defaults of service modules stay.
/// So do the extra permissions a built-in module registered, such as `notify:send`.
/// Composites added in Keycloak itself stay too.
/// A restart or an upgrade therefore never takes back a grant that `registerModule` gave.
export function plannedPermissions(ids: readonly string[]): ReadonlySet<string> {
  return new Set(catalogOf(ids));
}

/// The roles whose grants are defaults: given once per module, never given again at a start.
const DEFAULT_ROLE_NAMES: readonly string[] = ["member", "guest"];

async function ensureRoles(
  kc: Keycloak,
  plan: readonly RolePlan[],
  managed: ReadonlySet<string>,
  fresh: ReadonlySet<string>,
): Promise<void> {
  const byName = await planRoles(kc, plan, managed, fresh);
  const defaultRole = `default-roles-${kc.realm()}`;
  await setComposites(kc, defaultRole, ["member"], byName, "keep");
}

/// What bootstrap makes for built-in module `id` alone: its three levels, `<id>:admin` in `admin`, and the `member`
/// and `guest` defaults bootstrap plans for it. For a module that joins the running server: a dormant built-in module
/// once the service module that held its id is gone. Every later start makes them again with the rest.
export async function bootstrapModule(state: AppState, id: string): Promise<void> {
  const pool = state.db().sql;
  try {
    // A module that wakes gets its defaults, as an install gives them; its old roles went with the service module.
    await planRoles(await Keycloak.new(state), rolePlan([id]), plannedPermissions([id]), new Set([id]));
    await recordDefaults(pool, await defaultsGiven(pool, await Keycloak.new(state)), [id]);
  } finally {
    // A person read between the old module's unregister and these grants would otherwise keep a cached entry
    // without them, and the woken module would answer 403 until it expires.
    forgetUsers();
  }
}

/// Creates the roles of `plan` and sets their `managed` composites; answers the realm's roles by name.
/// `member` and `guest` get the defaults of the modules in `fresh` only.
async function planRoles(
  kc: Keycloak,
  plan: readonly RolePlan[],
  managed: ReadonlySet<string>,
  fresh: ReadonlySet<string>,
): Promise<Map<string, unknown>> {
  for (const role of plan) {
    const body = { name: role.name, description: `omz ${role.name}` };
    await ignoreConflict(kc.send(kc.request("POST", kc.url(["roles"])).json(canonical(body)), "role"));
  }
  const url = kc.url(["roles"]);
  url.searchParams.append("briefRepresentation", "true");
  url.searchParams.append("max", "10000");
  const reps = asArray(await kc.getJson<Json>(url, "role"));
  const byName = new Map<string, unknown>();
  for (const rep of reps) {
    const name = stringField(rep, "name");
    if (name === undefined) continue;
    byName.set(name, { id: field(rep, "id") ?? null, name });
  }
  for (const role of plan) {
    if (DEFAULT_ROLE_NAMES.includes(role.name)) {
      // A module's defaults are given once; after that the role keeps those it still holds and gets none back.
      // A built-in level it holds that no plan gives it still goes, as in v0.2.5.
      const held = await compositeNames(kc, role.name);
      const defaults = role.composites.filter(
        (permission) => held.includes(permission) || fresh.has(permission.slice(0, permission.lastIndexOf(":"))),
      );
      await setComposites(kc, role.name, defaults, byName, "remove", managed);
    } else {
      await setComposites(kc, role.name, role.composites, byName, "remove", managed);
    }
  }
  return byName;
}

/// The names of the roles `role` holds directly.
async function compositeNames(kc: Keycloak, role: string): Promise<string[]> {
  const current = asArray(await kc.getJson<Json>(kc.url(["roles", role, "composites"]), "role"));
  return current.flatMap((rep) => {
    const name = stringField(rep, "name");
    return name === undefined ? [] : [name];
  });
}

export async function setComposites(
  kc: Keycloak,
  role: string,
  wanted: string[],
  byName: Map<string, unknown>,
  extra: Extra,
  managed?: ReadonlySet<string>,
): Promise<void> {
  const url = kc.url(["roles", role, "composites"]);
  const current = asArray(await kc.getJson<Json>(url, "role"));
  const names: string[] = [];
  for (const rep of current) {
    const name = stringField(rep, "name");
    if (name !== undefined) names.push(name);
  }
  const [toAdd, toRemove] = differences(names, wanted);
  const add: unknown[] = [];
  for (const name of toAdd) {
    if (byName.has(name)) add.push(byName.get(name));
  }
  if (add.length > 0) {
    await kc.send(kc.request("POST", url).json(canonical(add)), "role");
  }
  const remove = current.filter((rep) => {
    const name = stringField(rep, "name");
    return name !== undefined && toRemove.some((r) => r === name) && (managed === undefined || managed.has(name));
  });
  if (extra === "remove" && remove.length > 0) {
    await kc.send(kc.request("DELETE", url).json(canonical(remove)), "role");
  }
}

async function clientUuid(kc: Keycloak): Promise<string | undefined> {
  return clientUuidOf(kc, CLIENT_ID);
}

async function clientUuidOf(kc: Keycloak, clientId: string): Promise<string | undefined> {
  const url = kc.url(["clients"]);
  url.searchParams.append("clientId", clientId);
  const clients = asArray(await kc.getJson<Json>(url, "client"));
  const first = clients[0];
  return first === undefined ? undefined : stringField(first, "id");
}

async function ensureClient(kc: Keycloak, secret: string, pub: string | undefined): Promise<void> {
  const rep = canonical(clientRep(secret, pub));
  let id: string;
  const existing = await clientUuid(kc);
  if (existing !== undefined) {
    const url = kc.url(["clients", existing]);
    await kc.send(kc.request("PUT", url).json(rep), "client");
    id = existing;
  } else {
    const url = kc.url(["clients"]);
    const response = await kc.send(kc.request("POST", url).json(rep), "client");
    // `HeaderValue::to_str` takes visible ASCII and tabs only; anything else counts as no header.
    const location = response.headers.get("location");
    if (location === null || !/^[\t\x20-\x7e]*$/.test(location)) {
      throw keycloakError("Keycloak did not return the client id");
    }
    id = location.slice(location.lastIndexOf("/") + 1);
  }
  await grantRealmAdmin(kc, id);
}

async function grantRealmAdmin(kc: Keycloak, client: string): Promise<void> {
  const account = await kc.getJson<Json>(
    kc.url(["clients", client, "service-account-user"]),
    "client",
  );
  const accountId = stringField(account, "id");
  if (accountId === undefined) throw keycloakError("the client has no service account");
  const management = await clientUuidOf(kc, "realm-management");
  if (management === undefined) throw keycloakError("the realm has no realm-management client");
  const role = await kc.getJson<Json>(
    kc.url(["clients", management, "roles", "realm-admin"]),
    "role",
  );
  const body = [{ id: field(role, "id") ?? null, name: "realm-admin" }];
  const url = kc.url(["users", accountId, "role-mappings", "clients", management]);
  await kc.send(kc.request("POST", url).json(canonical(body)), "role");
}

export function redirectUris(pub: string | undefined): string[] {
  const out: string[] = [];
  if (pub !== undefined) out.push(`${pub}${CALLBACK_PATH}`);
  out.push(CALLBACK_PATH);
  return out;
}

export function clientRep(secret: string, pub: string | undefined): JsonObject {
  return {
    clientId: CLIENT_ID,
    name: "Omegastar Zero server",
    protocol: "openid-connect",
    enabled: true,
    publicClient: false,
    clientAuthenticatorType: "client-secret",
    secret,
    standardFlowEnabled: true,
    directAccessGrantsEnabled: true,
    serviceAccountsEnabled: true,
    implicitFlowEnabled: false,
    frontchannelLogout: true,
    rootUrl: pub ?? "",
    baseUrl: "/",
    redirectUris: redirectUris(pub),
    webOrigins: ["+"],
    attributes: { "post.logout.redirect.uris": "+", "pkce.code.challenge.method": "S256" },
    defaultClientScopes: ["profile", "email", "roles", "web-origins", "basic", "acr"],
    optionalClientScopes: [ADMIN_SCOPE, "offline_access"],
  };
}

async function ensureProfile(kc: Keycloak): Promise<void> {
  const url = kc.url(["users", "profile"]);
  const profile = await kc.getJson<Json>(url, "user profile");
  await kc.send(kc.request("PUT", url).json(canonical(mergeProfile(profile))), "user profile");
}

/// The user profile with the server's attributes added, names optional and unmanaged attributes on.
/// Returns a new value; `profile` stays as it was.
export function mergeProfile(input: Json): Json {
  const profile: Json = cloneJson(input);
  if (!isObject(profile)) return profile;
  profile["unmanagedAttributePolicy"] = "ENABLED";
  if (!Object.hasOwn(profile, "attributes")) profile["attributes"] = [];
  const attributes = profile["attributes"];
  if (!Array.isArray(attributes)) return profile;
  for (const attribute of attributes as Json[]) {
    const name = stringField(attribute, "name");
    if ((name === "firstName" || name === "lastName") && isObject(attribute)) {
      delete attribute["required"];
    }
  }
  for (const [name, display, editors] of PROFILE) {
    const present = (attributes as Json[]).some((a) => stringField(a, "name") === name);
    if (!present) {
      const edit = editors === "Admin" ? ["admin"] : ["admin", "user"];
      attributes.push({
        name,
        displayName: display,
        permissions: { view: ["admin", "user"], edit },
        multivalued: name === SECONDARY_EMAILS,
      });
    }
  }
  return profile;
}

function googleRep(google: GoogleSso): JsonObject {
  return {
    alias: GOOGLE,
    providerId: GOOGLE,
    displayName: "Google",
    enabled: true,
    trustEmail: true,
    storeToken: false,
    addReadTokenRoleOnCreate: false,
    firstBrokerLoginFlowAlias: "first broker login",
    hideOnLogin: false,
    config: {
      clientId: google.client_id,
      clientSecret: google.client_secret.expose(),
      defaultScope: "openid profile email",
      syncMode: "IMPORT",
      useUserIpParam: "false",
      offlineAccess: "false",
    },
  };
}

/// Awaits `result` and swallows only a conflict (`already_exists`), as the Rust `Err(Error::Conflict)` arm.
export async function ignoreConflict(result: Promise<unknown>): Promise<void> {
  try {
    await result;
  } catch (error) {
    if (isKind(error, "conflict")) return;
    throw error;
  }
}

function keycloakError(message: string): OmzError {
  return OmzError.domain(502, "keycloak_error", message, "Check the Keycloak realm, then run setup again.");
}

// ---- local helpers (serde_json semantics) ----

function isKind(error: unknown, kind: string): boolean {
  return error instanceof OmzError && error.kind === kind;
}

/// A JSON object (`Value::Object`); core's `F64` and raw big integers are numbers.
function isObject(value: Json): value is JsonObject {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

/// A deep copy of a JSON value (`Value::clone`); numbers core's `parseJson` wrapped are immutable and shared.
function cloneJson(value: Json): Json {
  if (Array.isArray(value)) return value.map(cloneJson);
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const key of Object.keys(value)) out[key] = cloneJson(value[key]);
  return out;
}

/// `Value::get(key)`: the field of an object, `undefined` for anything else.
function field(value: Json, key: string): Json {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/// `value.get(key)?.as_str()`.
function stringField(value: Json, key: string): string | undefined {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
}

/// A `Vec<Value>` answer; anything else fails as a reqwest JSON decode error did.
function asArray(value: Json): Json[] {
  const parsed = z.array(z.unknown()).safeParse(value);
  if (!parsed.success) throw OmzError.upstream("keycloak", parsed.error);
  return parsed.data as Json[];
}

/// The check `settings::get::<String>` makes with serde.
function asString(value: unknown): string {
  return z.string().parse(value);
}

function parseUrl(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

/// `Url::domain()`: the host when it is a name, not an IP address.
function domainOf(url: URL): string | undefined {
  const host = url.hostname;
  if (host === "" || host.startsWith("[")) return undefined;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return undefined;
  return host;
}

/// `value` with every object's keys in byte order, recursively, as serde_json's `Map` (a `BTreeMap`
/// without `preserve_order`) serializes them: core's `sortKeys`.
function canonical(value: Json): Json {
  return sortKeys(value);
}
