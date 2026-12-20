/**
 * How OMZ's server reaches the file engine as a person, with no impersonation in Keycloak.
 *
 * - Drive itself is the service account of the `omz-drive` client (`client_credentials`), which the engine takes
 *   as its admin.
 * - A person is their engine account, reached with a short-lived app token sent as Basic auth. The engine's own
 *   admin command makes the token (`opencloud auth-app create`, run in the Drive pod; `mint`). On first use Drive
 *   makes the account over the engine's Graph API; its user name is the person's id, which is also the `sub` a sync
 *   app's sign-in carries. Every new token first puts the account's engine role in line with the person's Drive
 *   permission.
 * - A leaver (the hand-over) is reached the same way, without the permission check and without making an account.
 *
 * Tokens live in memory only and are made again shortly before they expire.
 */

import { logger, OmzError } from "../../core/index.ts";
import type { Who } from "./backend.ts";
import { errors } from "./model.ts";

const log = logger("omz_drive::accounts");

/** The engine role a Drive permission gives (the engine's app role display names). */
export type EngineRole = "Admin" | "User" | "User Light";

/** What Drive needs to know about a person to keep their engine account. */
export interface PersonFacts {
  name: string;
  email: string | null;
  /** `null`: the person holds no Drive permission. */
  role: EngineRole | null;
}

/** Hours a minted app token lasts; it is used until ten minutes before. */
export const TOKEN_HOURS = 2;
const TOKEN_USE_MS = TOKEN_HOURS * 3_600_000 - 600_000;

export interface AccountsOptions {
  /** Where the daemon reaches the engine, `http://<addr>:9200`. */
  base: string;
  /** `<keycloak>/realms/<realm>/protocol/openid-connect/token`, for Drive's own token. */
  tokenUrl: string;
  clientId: string;
  clientSecret: string;
  /** The person's name, email and Drive role. */
  facts: (person: string) => Promise<PersonFacts | null>;
  /** Makes an app token for the engine user `username` (the engine's admin command). */
  mint: (username: string) => Promise<string>;
  fetch?: typeof fetch;
}

interface GraphUser {
  id?: string;
  displayName?: string;
  mail?: string;
}

/** The engine's `Authorization` header for each identity. */
export class EngineAccounts {
  private readonly fetcher: typeof fetch;
  private system: { token: string; until: number } | null = null;
  private readonly people = new Map<string, { header: string; until: number }>();
  private readonly pending = new Map<string, Promise<string>>();
  private roles: { app: string; byName: Map<string, string> } | null = null;

  constructor(private readonly options: AccountsOptions) {
    this.fetcher = options.fetch ?? fetch;
  }

  async authorization(who: Who, signal?: AbortSignal): Promise<string> {
    if (who.kind === "system") return `Bearer ${await this.systemToken(signal)}`;
    const cached = this.people.get(who.person);
    if (cached !== undefined && cached.until > Date.now()) return cached.header;
    const running = this.pending.get(who.person);
    if (running !== undefined) return await running;
    const made = this.personHeader(who.person, who.leaver === true).finally(() => this.pending.delete(who.person));
    this.pending.set(who.person, made);
    return await made;
  }

  /** Drops what is cached for `who` after the engine refused it. */
  forget(who: Who): void {
    if (who.kind === "system") this.system = null;
    else this.people.delete(who.person);
  }

  private async personHeader(person: string, leaver: boolean): Promise<string> {
    if (!leaver) {
      const facts = await this.options.facts(person);
      if (facts === null || facts.role === null) {
        throw OmzError.domain(403, "drive_denied", "this person cannot use Drive", "Ask an admin to give them Drive access.");
      }
      await this.ensureAccount(person, facts);
    }
    const token = await this.options.mint(person);
    const header = `Basic ${Buffer.from(`${person}:${token}`).toString("base64")}`;
    this.people.set(person, { header, until: Date.now() + TOKEN_USE_MS });
    return header;
  }

  /** The person's engine account exists, with their name, email and the engine role their permission gives. */
  private async ensureAccount(person: string, facts: PersonFacts): Promise<void> {
    const found = await this.graph("GET", `/v1.0/users/${encodeURIComponent(person)}`);
    let user: GraphUser;
    if (found.status === 404) {
      await found.body?.cancel();
      const body: Record<string, string> = { onPremisesSamAccountName: person, displayName: facts.name };
      if (facts.email !== null) body["mail"] = facts.email;
      user = await this.json<GraphUser>(await this.graph("POST", "/v1.0/users", body), "the engine did not make the account");
      log.info("made a Drive account", { person });
    } else {
      user = await this.json<GraphUser>(found, "the engine did not answer about the account");
      const patch: Record<string, string> = {};
      if (user.displayName !== facts.name) patch["displayName"] = facts.name;
      if (facts.email !== null && user.mail !== facts.email) patch["mail"] = facts.email;
      if (Object.keys(patch).length > 0 && user.id !== undefined) {
        const changed = await this.graph("PATCH", `/v1.0/users/${encodeURIComponent(user.id)}`, patch);
        await changed.body?.cancel();
      }
    }
    if (user.id === undefined || facts.role === null) return;
    await this.ensureRole(user.id, facts.role);
  }

  private async ensureRole(userId: string, role: EngineRole): Promise<void> {
    const roles = await this.appRoles();
    const wanted = roles.byName.get(role);
    if (wanted === undefined) throw errors.engine(`the engine has no ${role} role`);
    const path = `/v1.0/users/${encodeURIComponent(userId)}/appRoleAssignments`;
    const current = (await this.json<{ value?: { id?: string; appRoleId?: string }[] }>(await this.graph("GET", path), "no role list")).value ?? [];
    if (current.some((assignment) => assignment.appRoleId === wanted)) return;
    for (const assignment of current) {
      if (assignment.id === undefined) continue;
      const gone = await this.graph("DELETE", `${path}/${encodeURIComponent(assignment.id)}`);
      await gone.body?.cancel();
    }
    const made = await this.graph("POST", path, { principalId: userId, resourceId: roles.app, appRoleId: wanted });
    if (!made.ok) throw errors.engine(`the engine did not take the role (${made.status})`);
    await made.body?.cancel();
  }

  private async appRoles(): Promise<{ app: string; byName: Map<string, string> }> {
    if (this.roles !== null) return this.roles;
    const apps = await this.json<{ value?: { id?: string; appRoles?: { id?: string; displayName?: string }[] }[] }>(
      await this.graph("GET", "/v1.0/applications"),
      "no application list",
    );
    const app = apps.value?.[0];
    if (app?.id === undefined) throw errors.engine("the engine lists no application roles");
    const byName = new Map<string, string>();
    for (const role of app.appRoles ?? []) if (role.id !== undefined && role.displayName !== undefined) byName.set(role.displayName, role.id);
    this.roles = { app: app.id, byName };
    return this.roles;
  }

  private async graph(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${await this.systemToken()}` };
    if (body !== undefined) headers["content-type"] = "application/json";
    try {
      return await this.fetcher(`${this.options.base}/graph${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch (error) {
      log.warn("the file engine does not answer", { error: String(error) });
      throw errors.unavailable();
    }
  }

  private async json<T>(response: Response, what: string): Promise<T> {
    if (!response.ok) {
      await response.body?.cancel();
      throw errors.engine(`${what} (${response.status})`);
    }
    return (await response.json()) as T;
  }

  private async systemToken(signal?: AbortSignal): Promise<string> {
    if (this.system !== null && this.system.until > Date.now()) return this.system.token;
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.options.clientId,
      client_secret: this.options.clientSecret,
      scope: "openid",
    });
    let response: Response;
    try {
      response = await this.fetcher(this.options.tokenUrl, {
        method: "POST",
        body: form,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      if (signal?.aborted === true) throw error;
      throw OmzError.upstream("keycloak", error);
    }
    const answer = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
    if (!response.ok || answer.access_token === undefined) {
      log.warn("Keycloak gave Drive no token", { status: response.status, error: answer.error ?? null });
      throw errors.engine("Keycloak gave Drive no token");
    }
    this.system = { token: answer.access_token, until: Date.now() + Math.max(((answer.expires_in ?? 60) - 30) * 1000, 5000) };
    return answer.access_token;
  }
}

/** The token in `opencloud auth-app create`'s output (`token: <words>`), or `null`. */
export function mintedToken(output: string): string | null {
  const match = /^\s*token:\s*(\S.*?)\s*$/mu.exec(output);
  return match?.[1] ?? null;
}

/** The engine role a person's Drive permissions give; `null` without any. */
export function engineRole(can: (permission: string) => boolean): EngineRole | null {
  if (can("drive:admin")) return "Admin";
  if (can("drive:write")) return "User";
  if (can("drive:read")) return "User Light";
  return null;
}
