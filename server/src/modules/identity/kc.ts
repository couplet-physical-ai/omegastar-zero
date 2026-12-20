//! Keycloak admin REST client for the server's realm.

import { STATUS_CODES } from "node:http";

import { LRUCache } from "lru-cache";
import { z } from "zod";

import {
  type AppState,
  compareUtf8,
  F64,
  HINT_STARTING,
  type HttpClient,
  jsonText,
  OmzError,
  parseJson as serdeValue,
  parseUuid,
  type Secret,
  settings,
  sortKeys,
  type Sql,
} from "../../core/index.ts";
import { type CredentialRep, credentialRep, jsonInteger, PASSWORD, UPDATE_PASSWORD } from "./credentials.ts";

/// The realm every user, role and group lives in.
export const REALM = "omz";
/// The confidential client the server signs users in with and administers the realm through.
export const CLIENT_ID = "omz-server";
/// Settings key that points the server at another realm than [`REALM`], for tests against a shared Keycloak.
export const REALM_SETTING = "access.realm";
/// Settings key of the generated secret of [`CLIENT_ID`].
export const SECRET_SETTING = "access.client_secret";
/// User attribute holding a person's other emails, which sign in like the primary one.
export const SECONDARY_EMAILS = "secondary_emails";
const ADMIN_SCOPE = "kc-admin-api";
const MASTER = "master";
/// 30 seconds, in milliseconds.
const TOKEN_MARGIN = 30_000;
const HINT_KEYCLOAK = "Check that Keycloak is running and the server's Keycloak settings are right.";
const HINT_URL = "Set [keycloak] url in server.toml to an http(s) URL.";

/// Admin tokens by `<base>|<realm>|<client or user>`, each kept until shortly before it expires.
/// lru-cache measures their age on `performance.now()`, a monotonic clock like `Instant` in Rust.
/// A server holds a handful (one per realm and client), so a bound of 1,000 never evicts one in use.
const TOKENS = new LRUCache<string, string>({ max: 1000, ttl: TOKEN_MARGIN });

/// Whether an account may sign in.
export type Enabled = "Yes" | "No";
export const Enabled = { Yes: "Yes", No: "No" } as const;

/// Whether the user must change the password at the next sign-in. `Permanent` is the default.
export type PasswordKind = "Permanent" | "Temporary";
export const PasswordKind = { Permanent: "Permanent", Temporary: "Temporary" } as const;

/// A user to create. The email is also the username.
export interface NewUser {
  email: string;
  firstName: string;
  lastName: string;
  password: Secret | undefined;
  temporaryPassword: PasswordKind;
  enabled: Enabled;
  attributes: Record<string, string[]>;
}

/// Changes to a user. An absent field keeps it.
/// Attributes merge by key: a listed key takes the given values, an empty list removes it, others stay.
export interface UserPatch {
  email?: string | undefined;
  firstName?: string | undefined;
  lastName?: string | undefined;
  attributes?: Record<string, string[]> | undefined;
}

/// A user as Keycloak sends it (serde: camelCase, every field but `id` defaults when absent).
export class KcUser {
  constructor(
    public id: string,
    public email = "",
    public firstName = "",
    public lastName = "",
    public enabled = false,
    public attributes: Record<string, string[]> = {},
  ) {}

  /// Decodes a Keycloak user representation with [`KcUserSchema`]; throws zod's error on a wrong shape.
  static decode(value: unknown): KcUser {
    const rep = KcUserSchema.parse(value);
    return new KcUser(rep.id, rep.email, rep.firstName, rep.lastName, rep.enabled, rep.attributes);
  }

  /// First and last name, or the email when both are empty.
  displayName(): string {
    const name = `${this.firstName} ${this.lastName}`.trim();
    return name === "" ? this.email : name;
  }
}

/// A group as the API shows it (serde field order; `parent_id` is `null` at the top level).
export interface KcGroup {
  id: string;
  name: string;
  /// Full path such as `/teams/platform`.
  path: string;
  parent_id: string | null;
}

/// A Keycloak UUID in any form the `uuid` crate reads (hyphenated, simple, braced, urn), out lowercase hyphenated.
const KcUuid = z.string().transform((text, ctx) => {
  const parsed = parseUuid(text);
  if (typeof parsed === "string") return parsed;
  ctx.addIssue({ code: "custom", message: "invalid UUID" });
  return z.NEVER;
});

/// A user as Keycloak sends it: unknown fields are ignored, absent ones take their default, present ones must
/// have the right type (`null` included).
const KcUserSchema = z.object({
  id: KcUuid,
  email: z.string().default(""),
  firstName: z.string().default(""),
  lastName: z.string().default(""),
  enabled: z.boolean().default(false),
  attributes: z
    .record(z.string(), z.array(z.string()))
    .optional()
    .transform((attributes) => (attributes === undefined ? {} : sortKeys(attributes))),
});

const GroupRepSchema = z.object({
  id: KcUuid,
  name: z.string(),
  path: z.string().default(""),
  parentId: KcUuid.nullish(),
  subGroupCount: jsonInteger("u64").default(0),
});
type GroupRep = z.output<typeof GroupRepSchema>;

function intoGroup(rep: GroupRep, parent: string | undefined): KcGroup {
  return { id: rep.id, name: rep.name, path: rep.path, parent_id: rep.parentId ?? parent ?? null };
}

const TokenAnswerSchema = z.object({
  access_token: z.string(),
  expires_in: jsonInteger("u64").default(0),
});

function tokenAnswer(value: unknown): z.output<typeof TokenAnswerSchema> {
  return TokenAnswerSchema.parse(value);
}

/// A request to Keycloak being built, as reqwest's `RequestBuilder`: send it with [`Keycloak.send`].
export class KcRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers = new Headers();
  body: string | undefined;

  constructor(method: string, url: URL) {
    this.method = method.toUpperCase();
    this.url = new URL(url.href);
  }

  /// A JSON body, serde_json's text of `body` as given; `Content-Type: application/json` unless set.
  /// A `serde_json::Value` body must come with its keys sorted ([`sortedValue`]); a derived struct in field order.
  json(body: unknown): this {
    if (!this.headers.has("content-type")) this.headers.set("content-type", "application/json");
    this.body = jsonText(body);
    return this;
  }

  /// An `application/x-www-form-urlencoded` body with the fields in order.
  form(fields: [string, string][]): this {
    if (!this.headers.has("content-type")) this.headers.set("content-type", "application/x-www-form-urlencoded");
    this.body = new URLSearchParams(fields).toString();
    return this;
  }

  /// Appends query pairs to the URL.
  query(params: [string, string][]): this {
    for (const [key, value] of params) this.url.searchParams.append(key, value);
    return this;
  }

  /// Appends a header.
  header(name: string, value: string): this {
    this.headers.append(name, value);
    return this;
  }

  /// A raw text body.
  text(body: string): this {
    this.body = body;
    return this;
  }
}

type Holder = "users" | "groups";
const WHAT: Record<Holder, string> = { users: "user", groups: "group" };
type Expansion = "Direct" | "Effective";
type Change = "Add" | "Remove";

/// Options of a [`Keycloak`] client that have no Rust counterpart.
export interface KcOptions {
  /// Aborts every request of the client, as dropping the Rust handler future did.
  signal?: AbortSignal;
}

/// Admin client for one realm, holding a short-lived admin token.
export class Keycloak {
  readonly #http: HttpClient;
  readonly #base: URL;
  readonly #realm: string;
  readonly #token: string;
  readonly #tokenKey: string;
  readonly #signal: AbortSignal | undefined;

  private constructor(
    http: HttpClient,
    base: URL,
    realm: string,
    adminToken: string,
    tokenKey: string,
    signal: AbortSignal | undefined,
  ) {
    this.#http = http;
    this.#base = base;
    this.#realm = realm;
    this.#token = adminToken;
    this.#tokenKey = tokenKey;
    this.#signal = signal;
  }

  /// Admin client for the server's realm.
  /// Uses the `omz-server` service account once bootstrap stored its secret,
  /// and the master admin from the server config before that.
  /// `options.signal` (TS only) cancels this client's requests, as dropping the Rust future did,
  /// e.g. `c.req.raw.signal` when the caller disconnects.
  static async new(state: AppState, options: KcOptions = {}): Promise<Keycloak> {
    const sql = state.db().sql;
    const realm = await realmName(sql);
    const secret = await settings.get<string>(sql, SECRET_SETTING, expectString);
    return secret === undefined
      ? Keycloak.master(state, realm, options)
      : Keycloak.service(state, realm, secret, options);
  }

  static async service(state: AppState, realm: string, secret: string, options: KcOptions = {}): Promise<Keycloak> {
    const base = baseUrl(state);
    const form: [string, string][] = [
      ["grant_type", "client_credentials"],
      ["client_id", CLIENT_ID],
      ["client_secret", secret],
      ["scope", ADMIN_SCOPE],
    ];
    const tokenKey = serviceTokenKey(base, realm);
    const adminToken = await cachedToken(state.http(), base, realm, form, tokenKey, options.signal);
    return new Keycloak(state.http(), base, realm, adminToken, tokenKey, options.signal);
  }

  /// Admin client for `realm` authenticated as the master realm admin from the server config.
  static async master(state: AppState, realm: string, options: KcOptions = {}): Promise<Keycloak> {
    const base = baseUrl(state);
    const service = state.config().keycloak;
    const user = service.adminUser;
    const password = service.adminPassword;
    if (user === undefined || password === undefined) {
      throw OmzError.domain(
        503,
        "keycloak_not_configured",
        "no Keycloak admin credentials are configured",
        "Set [keycloak] admin_user and admin_password in server.toml.",
      );
    }
    const form: [string, string][] = [
      ["grant_type", "password"],
      ["client_id", "admin-cli"],
      ["username", user],
      ["password", password.expose()],
    ];
    const tokenKey = `${base.href}|${MASTER}|${user}`;
    const adminToken = await cachedToken(state.http(), base, MASTER, form, tokenKey, options.signal);
    return new Keycloak(state.http(), base, realm, adminToken, tokenKey, options.signal);
  }

  /// `Keycloak { base: "…", realm: "…", .. }`, never the token.
  toString(): string {
    return `Keycloak { base: ${JSON.stringify(this.#base.href)}, realm: ${JSON.stringify(this.#realm)}, .. }`;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return this.toString();
  }

  toJSON(): string {
    return this.toString();
  }

  realm(): string {
    return this.#realm;
  }

  /// Creates the user with its email as username and returns its id.
  async createUser(user: NewUser): Promise<string> {
    const rep: Record<string, unknown> = {
      username: user.email,
      email: user.email,
      emailVerified: true,
      enabled: user.enabled === Enabled.Yes,
      firstName: user.firstName,
      lastName: user.lastName,
      attributes: user.attributes,
    };
    if (user.password !== undefined) {
      rep.credentials = [
        {
          type: "password",
          value: user.password.expose(),
          temporary: user.temporaryPassword === PasswordKind.Temporary,
        },
      ];
    }
    const response = await this.send(this.request("POST", this.url(["users"])).json(sortedValue(rep)), "user");
    return idFromLocation(headerText(response, "location"));
  }

  async getUser(id: string): Promise<KcUser> {
    return this.getJson(this.url(["users", id]), "user", KcUser.decode);
  }

  /// Users matching `search` (email, name or username), `max` at most starting at `first`.
  async listUsers(search: string | undefined, first: number, max: number): Promise<KcUser[]> {
    const url = this.url(["users"]);
    url.searchParams.append("briefRepresentation", "false");
    url.searchParams.append("first", String(first));
    url.searchParams.append("max", String(max));
    if (search !== undefined) url.searchParams.append("search", search);
    return this.getJson(url, "user", users);
  }

  /// The one user whose [`SECONDARY_EMAILS`] holds `email`, ignoring case; `undefined` when none or several do.
  async userByAlias(email: string): Promise<KcUser | undefined> {
    const url = this.url(["users"]);
    url.searchParams.append("q", `${SECONDARY_EMAILS}:${email.trim().toLowerCase()}`);
    url.searchParams.append("briefRepresentation", "false");
    url.searchParams.append("max", "2");
    const found = await this.getJson(url, "user", users);
    return found.length === 1 ? found[0] : undefined;
  }

  async updateUser(id: string, patch: UserPatch): Promise<void> {
    await this.editUser(id, (rep) => applyPatch(rep, patch));
  }

  async setEnabled(id: string, enabled: Enabled): Promise<void> {
    await this.editUser(id, (rep) => {
      rep.enabled = enabled === Enabled.Yes;
    });
  }

  /// Reads the user's representation, lets `edit` change it and puts it back.
  async editUser(id: string, edit: (rep: Record<string, unknown>) => void): Promise<void> {
    const url = this.url(["users", id]);
    const rep = await this.getJson(url, "user", jsonObject);
    edit(rep);
    await this.send(this.request("PUT", url).json(sortedValue(rep)), "user");
  }

  async setPassword(id: string, password: Secret): Promise<void> {
    const url = this.url(["users", id, "reset-password"]);
    const body = { temporary: false, type: "password", value: password.expose() };
    await this.send(this.request("PUT", url).json(body), "user");
  }

  /// Realm roles granted to the user directly.
  async userRoles(id: string): Promise<string[]> {
    return this.roleNames("users", id, "Direct");
  }

  /// Every realm role the user holds, with composites and group roles expanded.
  async effectiveRoles(id: string): Promise<string[]> {
    return this.roleNames("users", id, "Effective");
  }

  /// Realm roles granted to the group directly; its members hold them too.
  async groupRoles(group: string): Promise<string[]> {
    return this.roleNames("groups", group, "Direct");
  }

  /// Every realm role the group grants, with composites expanded.
  async groupEffectiveRoles(group: string): Promise<string[]> {
    return this.roleNames("groups", group, "Effective");
  }

  private async roleNames(holder: Holder, id: string, expansion: Expansion): Promise<string[]> {
    const path = [holder, id, "role-mappings", "realm"];
    if (expansion === "Effective") path.push("composite");
    const roles = await this.getJson(this.url(path), WHAT[holder], jsonArray);
    return roles.flatMap((role) => {
      const name = getKey(role, "name");
      return typeof name === "string" ? [name] : [];
    });
  }

  async grantRoles(id: string, roles: string[]): Promise<void> {
    await this.mapRoles("users", id, roles, "Add");
  }

  async revokeRoles(id: string, roles: string[]): Promise<void> {
    await this.mapRoles("users", id, roles, "Remove");
  }

  async grantGroupRoles(group: string, roles: string[]): Promise<void> {
    await this.mapRoles("groups", group, roles, "Add");
  }

  async revokeGroupRoles(group: string, roles: string[]): Promise<void> {
    await this.mapRoles("groups", group, roles, "Remove");
  }

  private async mapRoles(holder: Holder, id: string, roles: string[], change: Change): Promise<void> {
    if (roles.length === 0) return;
    const reps = await this.roleReps(roles);
    const url = this.url([holder, id, "role-mappings", "realm"]);
    const request = this.request(change === "Add" ? "POST" : "DELETE", url);
    await this.send(request.json(sortedValue(reps)), WHAT[holder]);
  }

  /// The `{id, name}` representations of realm roles, failing with `not_found` on an unknown name.
  async roleReps(names: string[]): Promise<unknown[]> {
    const reps: unknown[] = [];
    for (const name of names) {
      const rep = await this.getJson<unknown>(this.url(["roles", name]), "role", anyJson);
      reps.push({ id: getKey(rep, "id") ?? null, name: getKey(rep, "name") ?? null });
    }
    return reps;
  }

  /// Every group, children included, sorted by path.
  async listGroups(): Promise<KcGroup[]> {
    const groups = await this.groupTree(undefined, this.url(["groups"]));
    groups.sort((a, b) => compareUtf8(a.path, b.path));
    return groups;
  }

  /// The groups at `url` and all below them, whose children are asked for at once.
  /// A failure is the one that a walk of one group at a time met first,
  /// going down the last group to its leaves before the group before it.
  private async groupTree(parent: string | undefined, url: URL): Promise<KcGroup[]> {
    url.searchParams.append("briefRepresentation", "true");
    url.searchParams.append("max", "10000");
    const reps = await this.getJson(url, "group", groupReps);
    const below = await Promise.allSettled(
      reps
        .filter((rep) => rep.subGroupCount > 0)
        .map((rep) => this.groupTree(rep.id, this.url(["groups", rep.id, "children"]))),
    );
    const groups = reps.map((rep) => intoGroup(rep, parent));
    for (const tree of below.toReversed()) {
      if (tree.status === "rejected") throw tree.reason;
      groups.push(...tree.value);
    }
    return groups;
  }

  /// Creates a group at the top level or under `parent` and returns its id.
  async createGroup(name: string, parent: string | undefined): Promise<string> {
    const url = parent === undefined ? this.url(["groups"]) : this.url(["groups", parent, "children"]);
    const response = await this.send(this.request("POST", url).json({ name }), "group");
    return idFromLocation(headerText(response, "location"));
  }

  async deleteUser(id: string): Promise<void> {
    await this.send(this.request("DELETE", this.url(["users", id])), "user");
  }

  async deleteGroup(id: string): Promise<void> {
    await this.send(this.request("DELETE", this.url(["groups", id])), "group");
  }

  async addMember(group: string, user: string): Promise<void> {
    await this.send(this.request("PUT", this.url(["users", user, "groups", group])), "group");
  }

  async removeMember(group: string, user: string): Promise<void> {
    await this.send(this.request("DELETE", this.url(["users", user, "groups", group])), "group");
  }

  async groupMembers(group: string): Promise<KcUser[]> {
    const url = this.url(["groups", group, "members"]);
    url.searchParams.append("briefRepresentation", "false");
    url.searchParams.append("max", "10000");
    return this.getJson(url, "group", users);
  }

  /// Users who hold realm role `role` directly, not through a group or another role.
  async roleUsers(role: string): Promise<KcUser[]> {
    const url = this.url(["roles", role, "users"]);
    url.searchParams.append("briefRepresentation", "false");
    url.searchParams.append("max", "10000");
    return this.getJson(url, "role", users);
  }

  /// The groups the user is a direct member of.
  async userGroups(user: string): Promise<KcGroup[]> {
    const url = this.url(["users", user, "groups"]);
    url.searchParams.append("briefRepresentation", "true");
    url.searchParams.append("max", "10000");
    const reps = await this.getJson(url, "user", groupReps);
    return reps.map((rep) => intoGroup(rep, undefined));
  }

  /// `<keycloak>/admin/realms/<realm>/<path…>`, each part percent-encoded as one segment.
  url(path: string[]): URL {
    return join(this.#base, ["admin", "realms"], [this.#realm], path);
  }

  /// `<keycloak>/admin/realms`, where realms are created.
  realmsUrl(): URL {
    return join(this.#base, ["admin", "realms"], [], []);
  }

  request(method: string, url: URL): KcRequest {
    return new KcRequest(method, url);
  }

  /// Sends `request` with the admin token. A token Keycloak refuses is not reused.
  async send(request: KcRequest, what: string): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.append("authorization", `Bearer ${this.#token}`);
    let response: Response;
    try {
      response = await this.#http.fetch(request.url, {
        method: request.method,
        headers,
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(this.#signal === undefined ? {} : { signal: this.#signal }),
      });
    } catch (error) {
      throw upstream(error);
    }
    if (response.status === 401) TOKENS.delete(this.#tokenKey);
    return checked(response, what);
  }

  /// Drops the cached service-account token of this realm, which a new `frontendUrl` invalidates.
  forgetServiceToken(): void {
    TOKENS.delete(serviceTokenKey(this.#base, this.#realm));
  }

  /// GETs `url` and decodes the JSON answer; `decode` checks its shape as serde did (a cast when absent).
  async getJson<T>(url: URL, what: string, decode?: (value: unknown) => T): Promise<T> {
    const response = await this.send(this.request("GET", url), what);
    return readJson(response, decode);
  }

  // ---- credentials.rs ----

  /// The user's credentials, without their secrets.
  async credentials(user: string): Promise<CredentialRep[]> {
    return this.getJson(this.url(["users", user, "credentials"]), "user", (value) =>
      jsonArray(value).map(credentialRep),
    );
  }

  /// The identity providers linked to the account, such as `google`.
  async linkedProviders(user: string): Promise<string[]> {
    const links = await this.getJson(this.url(["users", user, "federated-identity"]), "user", jsonArray);
    return links.flatMap((link) => {
      const provider = getKey(link, "identityProvider");
      return typeof provider === "string" ? [provider] : [];
    });
  }

  async renameCredential(user: string, id: string, label: string): Promise<void> {
    const url = this.url(["users", user, "credentials", id, "userLabel"]);
    await this.send(this.request("PUT", url).header("content-type", "text/plain").text(label), "credential");
  }

  async deleteCredential(user: string, id: string): Promise<void> {
    await this.send(this.request("DELETE", this.url(["users", user, "credentials", id])), "credential");
  }

  /// A temporary password must be changed at the next sign-in.
  async resetPassword(user: string, password: Secret, kind: PasswordKind): Promise<void> {
    const url = this.url(["users", user, "reset-password"]);
    const body = { temporary: kind === PasswordKind.Temporary, type: PASSWORD, value: password.expose() };
    await this.send(this.request("PUT", url).json(body), "password");
  }

  /// Removes the password, and any request to change it, so the account signs in with passkeys only.
  async removePassword(user: string): Promise<void> {
    const credentials = await this.credentials(user);
    for (const password of credentials.filter((c) => c.kind === PASSWORD)) {
      await this.deleteCredential(user, password.id);
    }
    await this.editUser(user, (rep) => {
      const actions = rep.requiredActions;
      if (Array.isArray(actions)) {
        rep.requiredActions = actions.filter((action) => action !== UPDATE_PASSWORD);
      }
    });
  }

  /// The required actions of the user, such as `UPDATE_PASSWORD` after a temporary password.
  async requiredActions(user: string): Promise<string[]> {
    const rep = await this.getJson<unknown>(this.url(["users", user]), "user", anyJson);
    const actions = getKey(rep, "requiredActions");
    if (!Array.isArray(actions)) return [];
    return actions.filter((action): action is string => typeof action === "string");
  }

  /// The id of the user whose email is exactly `email`, ignoring case.
  async userByEmail(email: string): Promise<string | undefined> {
    const url = this.url(["users"]);
    url.searchParams.append("email", email);
    url.searchParams.append("exact", "true");
    url.searchParams.append("briefRepresentation", "true");
    const found = await this.getJson(url, "user", jsonArray);
    const user = found.find((u) => {
      const address = getKey(u, "email");
      return typeof address === "string" && eqIgnoreAsciiCase(address, email);
    });
    const id = getKey(user, "id");
    if (typeof id !== "string") return undefined;
    const parsed = parseUuid(id);
    return typeof parsed === "string" ? parsed : undefined;
  }
}

/// [`REALM`], or the realm named by [`REALM_SETTING`].
export async function realmName(sql: Sql): Promise<string> {
  return (await settings.get<string>(sql, REALM_SETTING, expectString)) ?? REALM;
}

/// The Keycloak base URL from the server config, such as `http://127.0.0.1:8180/kc`.
export function baseUrl(state: AppState): URL {
  const url = state.config().keycloak.url;
  if (url === undefined) {
    throw OmzError.domain(503, "keycloak_not_configured", "no Keycloak URL is configured", "Set [keycloak] url in server.toml.");
  }
  try {
    return new URL(url);
  } catch (error) {
    // The wording is the URL parser's own (Rust printed the url crate's `ParseError`).
    const why = error instanceof Error ? error.message : String(error);
    throw OmzError.domain(503, "keycloak_not_configured", `invalid Keycloak URL: ${why}`, HINT_URL);
  }
}

/// `base` with every part appended. Each item is one percent-encoded path segment via `encodeURIComponent`.
/// Security: `.` and `..` items are dropped. The characters `/`, `?`, `#`, `\` and `%` are encoded.
/// An item cannot change the request path, reach another admin endpoint, or enter the query or fragment.
export function join(base: URL, a: string[], b: string[], c: string[]): URL {
  const url = new URL(base.href);
  url.search = "";
  if (!url.href.slice(url.protocol.length).startsWith("/")) {
    throw OmzError.domain(503, "keycloak_not_configured", `${base.href} cannot be a base URL`, HINT_URL);
  }
  const segments = [...a, ...b, ...c]
    .filter((segment) => segment !== "." && segment !== "..")
    .map((segment) => encodeURIComponent(segment.toWellFormed()));
  url.pathname = [url.pathname.replace(/\/$/, ""), ...segments].join("/");
  return url;
}

function serviceTokenKey(base: URL, realm: string): string {
  return `${base.href}|${realm}|${CLIENT_ID}`;
}

/// An admin token for `realm`, reused until shortly before it expires.
async function cachedToken(
  http: HttpClient,
  base: URL,
  realm: string,
  form: [string, string][],
  key: string,
  signal?: AbortSignal,
): Promise<string> {
  const cached = TOKENS.get(key);
  if (cached !== undefined) return cached;
  const answer = await token(http, base, realm, form, tokenAnswer, signal);
  const lifetime = Math.floor(answer.expires_in * 1000 - TOKEN_MARGIN);
  // A token that ends within the margin is used once and not kept (lru-cache reads a ttl of 0 as "forever").
  if (lifetime > 0) TOKENS.set(key, answer.access_token, { ttl: lifetime });
  return answer.access_token;
}

/// Posts `form` to the token endpoint of `realm`; `decode` checks the answer's shape (a cast when absent).
export async function token<T>(
  http: HttpClient,
  base: URL,
  realm: string,
  form: [string, string][],
  decode?: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  const url = join(base, ["realms"], [realm], ["protocol", "openid-connect", "token"]);
  let response: Response;
  try {
    response = await http.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
      ...(signal === undefined ? {} : { signal }),
    });
  } catch (error) {
    throw upstream(error);
  }
  return readJson(await checked(response, "token"), decode);
}

/// A failed or unreadable Keycloak call: `Error::Upstream { service: "keycloak" }`.
export function upstream(error: unknown): OmzError {
  return OmzError.upstream("keycloak", error);
}

/// `response` when it succeeded, else the error [`statusError`] makes of it.
export async function checked(response: Response, what: string): Promise<Response> {
  const status = response.status;
  if (status >= 200 && status <= 299) return response;
  let body = "";
  try {
    body = await response.text();
  } catch {
    body = "";
  }
  throw statusError(status, what, body);
}

/// The error for a failed Keycloak answer about `what`.
export function statusError(status: number, what: string, body: string): OmzError {
  if (what === "token" && oauthError(body) === "invalid_grant") {
    return OmzError.domain(
      401,
      "invalid_credentials",
      keycloakMessage(body) ?? "invalid credentials",
      "Check the email and password.",
    );
  }
  if (status === 404) return OmzError.notFound(what);
  if (status === 409) return OmzError.conflict("already_exists", `this ${what} already exists`);
  if (status === 400 && what !== "token") {
    return profileRefusal(body) ?? OmzError.badRequest("rejected", keycloakMessage(body) ?? `invalid ${what}`);
  }
  const answered = `${status} ${STATUS_CODES[status] ?? ""}`.trimEnd();
  if (status === 502 || status === 503 || status === 504) {
    return OmzError.domain(
      503,
      "service_starting",
      `Keycloak is starting (it answered ${answered} for a ${what} request)`,
      HINT_STARTING,
    );
  }
  return OmzError.domain(502, "keycloak_error", `Keycloak answered ${answered} for a ${what} request`, HINT_KEYCLOAK);
}

/// The request field each of Keycloak's user-profile attributes comes from.
const PROFILE_FIELDS: Record<string, string> = { firstName: "name", lastName: "name", email: "email", username: "email" };

/// Plain words for Keycloak's user-profile message keys; any other key keeps Keycloak's text.
const PROFILE_MESSAGES: Record<string, string> = {
  "error-person-name-invalid-character":
    'A name may not contain any of these characters: < > & " $ % ! # ? § ; * ~ / \\ | ^ = [ ] { } ( )',
  "error-invalid-email": "Enter a valid email address",
  "error-username-invalid-character": "Enter a valid email address",
  "error-user-attribute-required": "This is required",
  "error-invalid-length": "This is too long",
  "error-invalid-length-too-long": "This is too long",
};

/// Keycloak's refusal of a user's profile, such as a name with a character it does not allow, as a field error
/// on the request field the value came from. `undefined` when the body is not a user-profile refusal.
function profileRefusal(body: string): OmzError | undefined {
  const value = parseJson(body);
  const listed = getKey(value, "errors");
  const errors = Array.isArray(listed) ? listed : [value];
  const fields: Record<string, string> = {};
  for (const error of errors) {
    const attribute = getKey(error, "field");
    const key = getKey(error, "errorMessage");
    if (typeof attribute !== "string" || typeof key !== "string") return undefined;
    const field = PROFILE_FIELDS[attribute] ?? attribute;
    fields[field] ??= PROFILE_MESSAGES[key] ?? key;
  }
  const names = Object.keys(fields);
  const first = names[0];
  if (first === undefined) return undefined;
  if (names.length === 1) return OmzError.field("rejected", first, fields[first] ?? "");
  return OmzError.invalid("rejected", names.map((name) => fields[name]).join("; "), fields);
}

/// The OAuth `error` code of a token endpoint answer.
function oauthError(body: string): string | undefined {
  const value = parseJson(body);
  const error = getKey(value, "error");
  return typeof error === "string" ? error : undefined;
}

/// The human message of a Keycloak error body, if it has one.
function keycloakMessage(body: string): string | undefined {
  const value = parseJson(body);
  for (const key of ["errorMessage", "error_description", "error"]) {
    const message = getKey(value, key);
    if (typeof message === "string") return message;
  }
  return undefined;
}

/// `serde_json::from_str::<Value>(body).ok()`.
function parseJson(body: string): unknown {
  try {
    return serdeValue(body);
  } catch {
    return undefined;
  }
}

/// The id at the end of a `Location` header of a create answer.
export function idFromLocation(location: string | undefined): string {
  const last = location === undefined ? undefined : location.slice(location.lastIndexOf("/") + 1);
  const id = last === undefined ? undefined : parseUuid(last);
  if (typeof id !== "string") {
    throw OmzError.domain(502, "keycloak_error", "Keycloak did not return the id of the created record", HINT_KEYCLOAK);
  }
  return id;
}

/// A header value that `HeaderValue::to_str` accepts (visible ASCII and tabs), else `undefined`.
function headerText(response: Response, name: string): string | undefined {
  const value = response.headers.get(name);
  if (value === null) return undefined;
  return /^[\t\x20-\x7e]*$/.test(value) ? value : undefined;
}

/// Applies `patch` to a user representation.
export function applyPatch(rep: Record<string, unknown>, patch: UserPatch): void {
  const fields: [string, string | undefined][] = [
    ["email", patch.email],
    ["firstName", patch.firstName],
    ["lastName", patch.lastName],
  ];
  for (const [key, value] of fields) {
    if (value !== undefined) rep[key] = value;
  }
  // The realm uses the email as username, so the username follows a new email.
  if (patch.email !== undefined) rep.username = patch.email;
  const changes = patch.attributes;
  if (changes === undefined) return;
  let attributes = rep.attributes;
  if (!isObject(attributes)) {
    attributes = {};
    rep.attributes = attributes;
  }
  const target = attributes as Record<string, unknown>;
  for (const key of Object.keys(changes).toSorted(compareUtf8)) {
    const values = changes[key] ?? [];
    if (values.length === 0) delete target[key];
    else target[key] = [...values];
  }
}

// ---- JSON helpers: serde_json semantics ----

/// A deep copy of a JSON value with object keys sorted by bytes at every depth, as a `serde_json::Value`
/// (a `BTreeMap` without `preserve_order`) serializes: core's [`sortKeys`].
export function sortedValue(value: unknown): unknown {
  return sortKeys(value);
}

/// reqwest's `Response::json`: the whole body as strict UTF-8 (no BOM skipping), read by serde_json.
async function readJson<T>(response: Response, decode?: (value: unknown) => T): Promise<T> {
  let value: unknown;
  try {
    const bytes = await response.arrayBuffer();
    value = serdeValue(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (error) {
    throw upstream(error);
  }
  if (decode === undefined) return value as T;
  try {
    return decode(value);
  } catch (error) {
    throw upstream(error);
  }
}

/// A JSON object (`Value::Object`); core's [`F64`] and raw big integers are numbers.
function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

/// `Value::get(key)` on an object, `undefined` for anything else.
function getKey(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

/// A `settings::get::<String>` value.
function expectString(value: unknown): string {
  return z.string().parse(value);
}

function anyJson(value: unknown): unknown {
  return value;
}

/// A `Vec<Value>` answer.
function jsonArray(value: unknown): unknown[] {
  return z.array(z.unknown()).parse(value);
}

/// A `Map<String, Value>` answer (core's `F64` and raw big integers are numbers, not objects).
function jsonObject(value: unknown): Record<string, unknown> {
  return z.custom<Record<string, unknown>>(isObject, "expected a JSON object").parse(value);
}

function users(value: unknown): KcUser[] {
  return jsonArray(value).map((rep) => KcUser.decode(rep));
}

function groupReps(value: unknown): GroupRep[] {
  return z.array(GroupRepSchema).parse(value);
}

// ---- text helpers ----

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}
