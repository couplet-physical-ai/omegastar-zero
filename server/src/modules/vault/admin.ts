//! Vaultwarden's admin API: invites, account states and the `Shared` organization.

import { createHash } from "node:crypto";
import { STATUS_CODES } from "node:http";

import { z } from "zod";

import {
  type AppState,
  deserializeJson,
  i32,
  i64,
  logger,
  OmzError,
  type PersonRef,
  type Secret,
  serde,
  settings,
  sortKeys,
} from "../../core/index.ts";
import type { HttpClient, HttpInit } from "../../core/index.ts";

const log = logger("omz_vault::admin");

/// Name of the organization every person shares items through.
export const SHARED_ORG = "Shared";
const COOKIE_NAME = "VW_ADMIN";
const HINT_VAULT = "Check that Vaultwarden runs and that the server's vault admin token matches its ADMIN_TOKEN.";

/// Admin sessions by Vaultwarden URL and admin token.
/// Vaultwarden rate-limits admin sign-ins (3 per 5 minutes by default), so a session is reused until it expires.
const SESSIONS = new Map<string, string>();

/// Sign-ins under way, by the same key: requests that need a session at the same time share one sign-in.
const LOGINS = new Map<string, Promise<string>>();

/// Where the last admin session is kept, so a restarted server reuses it instead of signing in again.
/// Vaultwarden ends an admin session after 20 minutes by default; an ended one answers 401 and the server signs in.
const SESSION_SETTING = "passwords.admin_session";

/// The stored session: the Vaultwarden URL, the SHA-256 of the admin token that opened it, and the cookie.
const StoredSession = z.object({ url: z.string(), token: z.string(), cookie: z.string() });

/// Where a person's vault account stands (serde `rename_all = "snake_case"`).
export type Account = "none" | "invited" | "registered" | "disabled";
export const Account = {
  /// No Vaultwarden account for this email.
  None: "none",
  /// Invited; the person has not chosen a master password yet.
  Invited: "invited",
  Registered: "registered",
  Disabled: "disabled",
} as const satisfies Record<string, Account>;

/// Vaultwarden's membership type for an organization admin, who may invite and confirm members.
export const ORG_ADMIN = 1;

/// `VaultOrg`'s `Deserialize`: `#[serde(rename = "type", default)] role: Option<i64>`.
const VAULT_ORG = serde(z.object({ id: z.string(), name: z.string(), type: i64().nullish() }), { name: "VaultOrg" });

/// `VaultUser`'s `Deserialize`: `name` and `organizations` default, `userEnabled` defaults to true.
const VAULT_USER = serde(
  z.object({
    id: z.string(),
    email: z.string(),
    name: z.string().default(""),
    _status: i32(),
    userEnabled: z.boolean().default(true),
    organizations: z.array(VAULT_ORG).default([]),
  }),
  { name: "VaultUser" },
);

/// What `GET /admin/users` answers.
const VAULT_USERS = z.array(VAULT_USER);

/// An organization as Vaultwarden's admin user list carries it.
export class VaultOrg {
  constructor(
    readonly id: string,
    readonly name: string,
    /// The member's role, `type` on the wire: 0 owner, 1 admin, 2 user, 3 manager.
    readonly role: number | undefined,
  ) {}

  /// Whether the member may confirm others: an owner or an admin.
  manages(): boolean {
    return this.role === 0 || this.role === ORG_ADMIN;
  }

}

/// A user as Vaultwarden's admin API lists it. [`VaultUser.from`] reads the JSON names serde reads.
export class VaultUser {
  constructor(
    readonly id: string,
    readonly email: string,
    readonly name: string,
    /// `_status`: 0 registered, 1 invited. Vaultwarden 1.37 never sends 2 here; a disabled account has `userEnabled` false.
    readonly status: number,
    /// Whether the account may sign in: `userEnabled`, which only the admin API's user list carries.
    readonly enabled: boolean,
    /// Organizations the user is a confirmed member of.
    readonly organizations: VaultOrg[],
  ) {}

  /// `#[derive(Deserialize)]`: [`VAULT_USER`]'s output as a `VaultUser`.
  static from(value: z.output<typeof VAULT_USER>): VaultUser {
    const orgs = value.organizations.map((org) => new VaultOrg(org.id, org.name, org.type ?? undefined));
    return new VaultUser(value.id, value.email, value.name, value["_status"], value.userEnabled, orgs);
  }

  /// `serde_json::from_slice::<VaultUser>`.
  static parse(bytes: Uint8Array): VaultUser {
    return VaultUser.from(deserializeJson(bytes, VAULT_USER, { paths: false }));
  }

  account(): Account {
    if (!this.enabled || this.status >= 2) return Account.Disabled;
    if (this.status === 1) return Account.Invited;
    return Account.Registered;
  }

  /// Whether this account has `email`, trimmed and without regard to ASCII case.
  is(email: string): boolean {
    return eqIgnoreAsciiCase(this.email.trim(), email.trim());
  }

  sharedOrg(): VaultOrg | undefined {
    return this.organizations.find((org) => org.name === SHARED_ORG);
  }
}

/// The id of the `Shared` organization, if any member of it exists.
export function sharedOrgId(users: readonly VaultUser[]): string | undefined {
  for (const user of users) {
    const org = user.sharedOrg();
    if (org !== undefined) return org.id;
  }
  return undefined;
}

type Switch = "Enable" | "Disable";
const Switch = { Enable: "Enable", Disable: "Disable" } as const satisfies Record<Switch, Switch>;

/// One admin request, sent again after a fresh sign-in when the session expired.
interface AdminRequest {
  method: "GET" | "POST";
  url: string;
  /// JSON body (`RequestBuilder::json`), serialized with sorted keys as serde_json's `json!` map does.
  json?: unknown;
}

/// Forgets the admin sessions this process holds, as a restart does. The stored session stays.
export function forgetSessions(): void {
  SESSIONS.clear();
}

/// Client for the admin API of the Vaultwarden behind `config.vault`.
export class VaultAdmin {
  private constructor(
    private readonly state: AppState,
    private readonly http: HttpClient,
    private readonly base: string,
    private readonly token: Secret,
  ) {}

  static new(state: AppState): VaultAdmin {
    const vault = state.config().vault;
    const base = vault.url;
    const token = vault.adminPassword;
    if (base === undefined || base === null || token === undefined || token === null) {
      throw OmzError.domain(
        503,
        "vault_not_configured",
        "the password vault is not configured",
        "Finish setup, or set vault.url and vault.admin_password in server.toml.",
      );
    }
    return new VaultAdmin(state, state.http(), base.replace(/\/+$/, ""), token);
  }

  /// The SHA-256 of the admin token, hex: a session opened with another token is not reused.
  private tokenHash(): string {
    return createHash("sha256").update(this.token.expose()).digest("hex");
  }

  private key(): string {
    return `${this.base}\n${this.tokenHash()}`;
  }

  /// The session to send with: the one this process holds, else the stored one, else a new sign-in.
  private async session(): Promise<string> {
    const held = SESSIONS.get(this.key());
    if (held !== undefined) return held;
    const stored = await this.stored();
    if (stored !== undefined) {
      SESSIONS.set(this.key(), stored);
      return stored;
    }
    return this.login();
  }

  /// A new session after `stale` was refused, unless another request has already signed in again.
  private async renew(stale: string): Promise<string> {
    const held = SESSIONS.get(this.key());
    if (held !== undefined && held !== stale) return held;
    SESSIONS.delete(this.key());
    return this.login();
  }

  /// Signs in once for every request that waits for it.
  private login(): Promise<string> {
    const key = this.key();
    const pending = LOGINS.get(key);
    if (pending !== undefined) return pending;
    const started = this.signIn().finally(() => LOGINS.delete(key));
    LOGINS.set(key, started);
    return started;
  }

  private async stored(): Promise<string | undefined> {
    try {
      const found = await settings.get(this.state.db().sql, SESSION_SETTING, StoredSession);
      if (found === undefined || found.url !== this.base || found.token !== this.tokenHash()) return undefined;
      return isHeaderText(found.cookie) && found.cookie !== "" ? found.cookie : undefined;
    } catch (error) {
      log.debug("no stored vault admin session", { error });
      return undefined;
    }
  }

  private async keep(cookie: string): Promise<void> {
    try {
      const value = { cookie, token: this.tokenHash(), url: this.base };
      await settings.set(this.state.db().sql, SESSION_SETTING, value);
    } catch (error) {
      log.debug("vault admin session not stored", { error });
    }
  }

  private async signIn(): Promise<string> {
    const form = new URLSearchParams([["token", this.token.expose()]]);
    let response: Response;
    try {
      response = await this.http.fetch(`${this.base}/admin`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
    } catch (error) {
      throw upstream(error);
    }
    let cookie: string | undefined;
    for (const value of response.headers.getSetCookie()) {
      if (!isHeaderText(value)) continue;
      cookie = sessionCookie(value);
      if (cookie !== undefined) break;
    }
    if (cookie === undefined) throw await vaultError(response);
    await discard(response);
    SESSIONS.set(this.key(), cookie);
    await this.keep(cookie);
    return cookie;
  }

  private async send(request: AdminRequest): Promise<Response> {
    const cookie = await this.session();
    const response = await this.sendWith(request, cookie);
    if (response.status !== 401) return checked(response);
    await discard(response);
    const fresh = await this.renew(cookie);
    return checked(await this.sendWith(request, fresh));
  }

  private async sendWith(request: AdminRequest, cookie: string): Promise<Response> {
    const headers: Record<string, string> = {};
    const init: HttpInit = { method: request.method, headers };
    if (request.json !== undefined) {
      headers["content-type"] = "application/json";
      // `json!` builds a `BTreeMap`: keys go out in byte order (core's `sortKeys`).
      init.body = JSON.stringify(sortKeys(request.json));
    }
    headers["cookie"] = `${COOKIE_NAME}=${cookie}`;
    try {
      return await this.http.fetch(request.url, init);
    } catch (error) {
      throw upstream(error);
    }
  }

  /// Checks that the admin token signs in.
  /// A session this token opened, in this process or stored by an earlier one, counts.
  async verify(): Promise<void> {
    await this.session();
  }

  async users(): Promise<VaultUser[]> {
    const response = await this.send({ method: "GET", url: `${this.base}/admin/users` });
    try {
      // `Response::json` is `serde_json::from_slice`.
      const bytes = new Uint8Array(await response.arrayBuffer());
      return deserializeJson(bytes, VAULT_USERS, { paths: false }).map((user) => VaultUser.from(user));
    } catch (error) {
      throw upstream(error);
    }
  }

  async invite(email: string): Promise<void> {
    const body = { email: email.trim().toLowerCase() };
    await discard(await this.send({ method: "POST", url: `${this.base}/admin/invite`, json: body }));
  }

  /// Sets `user`'s role in organization `org`, as the admin page's role menu does.
  async setOrgRole(user: string, org: string, role: number): Promise<void> {
    const body = { user_type: String(role), user_uuid: user, org_uuid: org };
    await discard(await this.send({ method: "POST", url: `${this.base}/admin/users/org_type`, json: body }));
  }

  /// Deletes the account with every item in its personal vault and its memberships.
  async deleteUser(user: string): Promise<void> {
    await discard(await this.send({ method: "POST", url: `${this.base}/admin/users/${user}/delete`, json: {} }));
  }

  private async switch(user: VaultUser, to: Switch): Promise<void> {
    const action = to === Switch.Enable ? "enable" : "disable";
    const url = `${this.base}/admin/users/${user.id}/${action}`;
    await discard(await this.send({ method: "POST", url, json: {} }));
  }

  // Vaultwarden routes these posts only with `Content-Type: application/json` (`format =
  // "application/json"`); without a JSON body it answers 404 and the account stays as it was.
  private async delete(user: VaultUser): Promise<void> {
    const url = `${this.base}/admin/users/${user.id}/delete`;
    await discard(await this.send({ method: "POST", url, json: {} }));
  }

  private async find(email: string): Promise<VaultUser | undefined> {
    return (await this.users()).find((user) => user.is(email));
  }

  /// Invites `email`, or re-enables a disabled account. An invited or registered account stays as it is.
  async ensureAccount(email: string): Promise<void> {
    const user = await this.find(email);
    if (user === undefined) return this.invite(email);
    if (user.account() === Account.Disabled) return this.switch(user, Switch.Enable);
  }

  /// `deactivate`: disables a live account.
  async disable(email: string): Promise<void> {
    const user = await this.find(email);
    if (user !== undefined && user.account() !== Account.Disabled) await this.switch(user, Switch.Disable);
  }

  /// `delete`: deletes the account with `email`, if any.
  async remove(email: string): Promise<void> {
    const user = await this.find(email);
    if (user !== undefined) await this.delete(user);
  }
}

/// The value of the `VW_ADMIN` cookie in a `Set-Cookie` header, if it sets one.
export function sessionCookie(header: string): string | undefined {
  let cookie: Bun.Cookie;
  try {
    cookie = Bun.Cookie.parse(header);
  } catch {
    return undefined;
  }
  return cookie.name === COOKIE_NAME && cookie.value !== "" ? cookie.value : undefined;
}

function upstream(cause: unknown): OmzError {
  return OmzError.upstream("vault", cause);
}

async function checked(response: Response): Promise<Response> {
  if (response.status >= 200 && response.status < 300) return response;
  throw await vaultError(response);
}

async function vaultError(response: Response): Promise<OmzError> {
  const status = response.status;
  let text = "";
  try {
    text = await response.text();
  } catch {
    text = "";
  }
  let detail: string | undefined;
  try {
    const body: unknown = JSON.parse(text);
    if (typeof body === "object" && body !== null && !Array.isArray(body)) {
      const message = (body as Record<string, unknown>)["message"];
      if (typeof message === "string") detail = message;
    }
  } catch {
    detail = undefined;
  }
  detail ??= Array.from(text).slice(0, 200).join("");
  return OmzError.domain(
    502,
    "vault_error",
    `Vaultwarden answered ${`${status} ${STATUS_CODES[status] ?? ""}`.trimEnd()}: ${detail.trim()}`,
    HINT_VAULT,
  );
}

/// Checks that the server reaches Vaultwarden and that its admin token works.
export async function bootstrap(state: AppState): Promise<void> {
  const admin = VaultAdmin.new(state);
  await admin.verify();
  const users = await admin.users();
  log.info("vault admin access works", { accounts: users.length });
}

/// Invites the person to Vaultwarden, so they can choose a master password in the app.
/// An existing account is kept; a disabled one is enabled again.
export async function provision(state: AppState, person: PersonRef): Promise<void> {
  await VaultAdmin.new(state).ensureAccount(person.email);
}

/// Disables the person's Vaultwarden account, which also ends their vault sessions.
export async function deactivate(state: AppState, person: PersonRef): Promise<void> {
  await VaultAdmin.new(state).disable(person.email);
}

/// Deletes the person's Vaultwarden account and their personal vault. Items in shared organizations stay.
/// Exported from the module as `delete` (Rust `omz_vault::delete`).
export async function deleteAccount(state: AppState, person: PersonRef): Promise<void> {
  await VaultAdmin.new(state).remove(person.email);
}

export { deleteAccount as delete };

// ---- helpers ----

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/// Rust's `str::eq_ignore_ascii_case`.
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return a.length === b.length && asciiLower(a) === asciiLower(b);
}

/// Whether `HeaderValue::to_str` accepts the value: visible ASCII and tabs only.
function isHeaderText(value: string): boolean {
  return /^[\t\x20-\x7e]*$/.test(value);
}

async function discard(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body is not needed.
  }
}
