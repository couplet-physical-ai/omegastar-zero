import type { Context } from "hono";
import { z } from "zod";

import {
  ADMIN,
  Actor,
  type AppState,
  actorOf,
  audit,
  compareUtf8,
  jsonBody,
  logger,
  type Module,
  OmzError,
  type OmzEnv,
  pathUuid,
  queryParams,
  Secret,
  serde,
  settings,
} from "../../core/index.ts";
import { catalog, liveUser, me } from "./auth.ts";
import { BUILTIN_ROLES, CALLBACK_PATH, GOOGLE_SETTING } from "./bootstrap.ts";
import { checkNewPassword, onlyPasswordChange, policyRefusal } from "./credentials.ts";
import {
  type Outcome,
  type Pair,
  LOCKED_GOOGLE,
  ReturnQuery,
  ReturnQuerySchema,
  begin,
  bool,
  finish,
  jsonResponse,
  loginErrorTarget,
  meBody,
  passkeysUnavailable,
  personOf,
  redirectTo,
  signIn,
} from "./flows.ts";
import { CLIENT_ID, Keycloak, PasswordKind, SECRET_SETTING, baseUrl, realmName, token } from "./kc.ts";
import { readLock, refusalPage, unfinishedPage } from "./lock.ts";
import { clearLockCookie, lockedReturn, withLockCookie } from "./lock-cookie.ts";
import { withRoleGrants } from "./key-roles.ts";
import { finishLockTest, idClaims, lockAllows, takeLockTest } from "./lock-api.ts";
import { googleClaims } from "./lock-google.ts";
import { endSignIn, undoRefusedSignIn } from "./lock-refusal.ts";
import * as store from "./store.ts";
import {
  type KeyView,
  type ListedKey,
  createApiKey,
  deleteSession,
  FOLLOWS_OWNER,
  ROLE_GRANTS,
  keyOwner,
  listKeys,
  takeLogin,
} from "./store.ts";
import { claims, clearSessionCookie, credential } from "./token.ts";

const MAX_NAME = 100;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 200;
/** What Keycloak says when the password is right but the account must change it first. */
const NOT_SET_UP = "Account is not fully set up";
const USIZE_MAX = 18_446_744_073_709_551_615n;

export const LoginSchema = serde(
  z.object({
    email: z.string(),
    password: z.string(),
    new_password: z
      .string()
      .optional()
      .describe("A new password, when the password is temporary (403 `password_change_required`).")
      .meta({ type: ["string", "null"] }),
  }),
  { name: "Login" },
);
export type Login = z.output<typeof LoginSchema>;

export interface Providers {
  password: boolean;
  google: boolean;
  /** Whether passkeys work here: only on a server with a domain. */
  passkey: boolean;
}

export const CallbackQuerySchema = serde(
  z.object({
    code: z.string().optional().describe("Authorization code"),
    state: z.string().optional().describe("The state the server sent to Keycloak"),
    error: z.string().optional().describe("OAuth error code when sign-in failed"),
    kc_action_status: z.string().optional().describe("How a passkey registration ended"),
  }),
  { name: "CallbackQuery" },
);
export type CallbackQuery = z.output<typeof CallbackQuerySchema>;

/** One page of a list, `{"items":[…],"next_cursor":null}`. */
export interface Items<T> {
  items: T[];
  next_cursor: string | null;
}

export const Items = {
  all<T>(items: T[]): Items<T> {
    return Items.page(items, undefined);
  },
  page<T>(items: T[], nextCursor: string | undefined): Items<T> {
    return { items, next_cursor: nextCursor ?? null };
  },
};

/** `?limit=&cursor=` of the lists this module pages itself. */
export interface PageQuery {
  /** Items per page, 50 by default, 200 at most. */
  limit?: number | undefined;
  /** `next_cursor` of the previous page. */
  cursor?: string | undefined;
}

/** A cursor as `usize::from_str` reads it: ASCII digits after an optional `+`, at most `usize::MAX`. */
const Cursor = z
  .string()
  .regex(/^\+?[0-9]+$/)
  .transform((text) => BigInt(text))
  .pipe(z.bigint().max(USIZE_MAX));

/** The offset a cursor stands for; the server makes cursors from offsets. */
export function offset(cursor: string | undefined): bigint {
  if (cursor === undefined) return 0n;
  const parsed = Cursor.safeParse(cursor);
  if (!parsed.success) {
    const reason = parsed.error.issues[0]?.message ?? "invalid";
    throw OmzError.badRequest("invalid_cursor", `the cursor was not made by the server: ${reason}`);
  }
  return parsed.data;
}

/** One page of `items` from `query`, with the cursor of the next page while there is one. */
export function page<T>(items: T[], query: PageQuery): Items<T> {
  const start = offset(query.cursor);
  const limit = BigInt(Math.min(Math.max(query.limit ?? DEFAULT_PAGE, 1), MAX_PAGE));
  const total = BigInt(items.length);
  const sum = start + limit;
  const end = sum > USIZE_MAX ? USIZE_MAX : sum;
  const next = end < total ? end.toString() : undefined;
  const from = start > total ? items.length : Number(start);
  return Items.page(items.slice(from, from + Number(limit)), next);
}

export const CreateKeySchema = serde(
  z.object({
    name: z.string(),
    scopes: z
      .array(z.string())
      .optional()
      .describe("Roles or permissions the key may use; the caller's own when absent.")
      .meta({ type: ["array", "null"], items: { type: "string" } }),
  }),
  { name: "CreateKey" },
);
export type CreateKey = z.output<typeof CreateKeySchema>;

/** A new API key. The token is shown only here. */
export interface CreatedKey {
  id: string;
  token: string;
  name: string;
  scopes: string[];
}

export interface TokenSet {
  access_token: string;
  /** The ID token, when the grant asked for `openid`. */
  id_token?: string | undefined;
}

/** `TokenSet`'s serde check of a token endpoint answer. */
const TokenSetSchema = z.object({ access_token: z.string(), id_token: z.string().optional() });

function tokenSet(value: unknown): TokenSet {
  const parsed = TokenSetSchema.parse(value);
  return parsed.id_token === undefined
    ? { access_token: parsed.access_token }
    : { access_token: parsed.access_token, id_token: parsed.id_token };
}

function isDomain(error: unknown, code: string): error is OmzError {
  return error instanceof OmzError && error.kind === "domain" && error.code === code;
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** POST /api/auth/login (auth.login) */
export const login =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const body = await jsonBody(c, LoginSchema);
    const oidc = await Oidc.load(state);
    const [email, grant] = await grantAnyEmail(state, oidc, body.email.trim(), body.password);
    if (grant.kind === "NotSetUp") return changeTemporary(state, email, body.new_password);
    const user = claims(grant.set.access_token).sub;
    return signIn(state, user);
  };

/**
 * Signs in with the primary email or any secondary one: when Keycloak does not know `typed`, the account
 * whose `secondary_emails` holds it signs in under its primary email. Answers the email that worked.
 */
async function grantAnyEmail(state: AppState, oidc: Oidc, typed: string, password: string): Promise<[string, Grant]> {
  let grant: Grant;
  try {
    grant = await oidc.passwordGrant(state, typed, password);
  } catch (error) {
    if (!isDomain(error, "invalid_credentials")) throw error;
    const primary = await primaryOfAlias(state, typed);
    if (primary === undefined) throw error;
    return [primary, await oidc.passwordGrant(state, primary, password)];
  }
  return [typed, grant];
}

/** The primary email of the account that has `email` as a secondary one. */
async function primaryOfAlias(state: AppState, email: string): Promise<string | undefined> {
  const owner = await (await Keycloak.new(state)).userByAlias(email);
  if (owner === undefined) return undefined;
  const primary = owner.email;
  return primary !== "" && asciiLower(primary) !== asciiLower(email) ? primary : undefined;
}

/** Signs in with a right temporary password: saves `newPassword`, which the person must choose first. */
async function changeTemporary(state: AppState, email: string, newPassword: string | undefined): Promise<Response> {
  const kc = await Keycloak.new(state);
  const user = await kc.userByEmail(email);
  if (user === undefined) throw OmzError.unauthorized();
  if (!onlyPasswordChange(await kc.requiredActions(user))) {
    throw OmzError.domain(
      403,
      "account_not_ready",
      "this account must finish a step in the browser first",
      "Sign in from the web app's sign-in page.",
    );
  }
  if (newPassword === undefined) {
    throw OmzError.domain(
      403,
      "password_change_required",
      "this password is temporary; choose a new one",
      "Send the request again with new_password.",
    );
  }
  checkNewPassword("new_password", newPassword);
  try {
    await kc.resetPassword(user, new Secret(newPassword), PasswordKind.Permanent);
  } catch (error) {
    throw policyRefusal("new_password", error);
  }
  const actor = Actor.user({ id: user, email, roles: [] });
  await audit.record(state.db().sql, actor, "access.password.change", `user:${user}`, { temporary: true });
  return signIn(state, user);
}

/** POST /api/auth/logout (auth.logout) */
export const logout =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const found = credential(c.req.raw.headers);
    if (found.kind === "Session") await deleteSession(state.db().sql, found.token);
    const headers = new Headers({ "set-cookie": clearSessionCookie() });
    const lockCookie = (await readLock(state)).enabled ? await clearLockCookie(state) : undefined;
    if (lockCookie !== undefined) headers.append("set-cookie", lockCookie);
    return new Response(null, { status: 204, headers });
  };

/** GET /api/me (auth.me) */
export const getMe =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> =>
    jsonResponse(meBody(await me(state, actorOf(c))), 200);

/** GET /api/auth/providers (auth.providers) */
export const providers =
  (state: AppState) =>
  async (_c: Context<OmzEnv>): Promise<Response> => {
    let google = false;
    let passkey = false;
    const db = state.dbIfAttached();
    if (db !== undefined) {
      google = (await settings.get(db.sql, GOOGLE_SETTING, bool)) ?? false;
      passkey = (await passkeysUnavailable(db.sql)) === undefined;
    }
    // While the lock is on, Google is the only way in.
    if ((await readLock(state)).enabled) {
      const only: Providers = { password: false, google: true, passkey: false };
      return jsonResponse(only, 200);
    }
    const answer: Providers = { password: true, google, passkey };
    return jsonResponse(answer, 200);
  };

/** GET /api/auth/google/start (auth.google_start) */
export const googleStart =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const query = queryParams(c, ReturnQuerySchema);
    const locked = (await readLock(state)).enabled;
    const returnTo = locked ? await lockedReturn(state, query.return) : ReturnQuery.appPath(query);
    // While locked, Google shows its account chooser, so a refused person can pick another account.
    const extra: Pair[] = locked ? [["kc_idp_hint", "google"], ...LOCKED_GOOGLE] : [["kc_idp_hint", "google"]];
    const url = await begin(state, c.req.raw.headers, { kind: "Login", returnTo }, extra);
    return redirectTo(url);
  };

/** GET /api/auth/callback (auth.callback) */
export const callback =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const query = queryParams(c, CallbackQuerySchema);
    const loginState = query.state;
    if (loginState === undefined) return redirectTo(loginErrorTarget(query.error));
    const sql = state.db().sql;
    const taken = await takeLogin(sql, loginState);
    const saved = taken?.login;
    if (saved === undefined) {
      const retry = await retrySignIn(state, c.req.raw);
      if (retry !== undefined) return retry;
      throw OmzError.badRequest("invalid_login_state", "this sign-in expired or was already used");
    }
    const test = await takeLockTest(sql, loginState);
    let outcome: Outcome;
    if (query.code !== undefined) {
      const set = await (
        await Oidc.load(state)
      ).token(state, [
        ["grant_type", "authorization_code"],
        ["code", query.code],
        ["redirect_uri", saved.redirectUri],
        ["code_verifier", saved.verifier],
      ]);
      // A lock test records the address and leaves the current session as it is.
      // Like every sign-in under the lock, it is checked on Google's own claims, never Keycloak's copy of them.
      if (test !== undefined) return finishLockTest(sql, test, await googleClaims(state, set.access_token));
      const lock = await readLock(state);
      const found = lock.enabled ? await googleClaims(state, set.access_token) : {};
      if (found === undefined) {
        // Google's claims could not be read, so nothing is decided: the account and its links stay as they are.
        await endSignIn(state, claims(set.access_token).sub);
        if (saved.flow.kind === "Handoff") await store.endHandoff(sql, saved.flow.id);
        return unfinishedPage(503);
      }
      differentEmail(found.email, idClaims(set.id_token).email);
      if (lock.enabled && !lockAllows(lock, found)) {
        await audit.record(sql, Actor.anonymous(), "access.google_lock_refused", "setting:access.google_lock", {
          email: found.email ?? null,
        });
        await undoRefusedSignIn(state, claims(set.access_token).sub, taken?.startedMs);
        // An app waiting on this sign-in hears at once that it ended.
        if (saved.flow.kind === "Handoff") await store.endHandoff(sql, saved.flow.id);
        return refusalPage();
      }
      outcome = { kind: "SignedIn", user: claims(set.access_token).sub, action: query.kc_action_status };
      const answer = await finish(state, saved.flow, outcome);
      return lock.enabled && saved.flow.kind === "Login" ? withLockCookie(state, answer, outcome.user) : answer;
    } else {
      if (test !== undefined) return finishLockTest(sql, test, undefined);
      outcome = { kind: "Failed", error: query.error ?? "missing_code" };
    }
    return finish(state, saved.flow, outcome);
  };

/** What Keycloak answered to an email and password. */
export type Grant =
  | { kind: "Tokens"; set: TokenSet }
  /** The password is right, but the account must finish a required action first. */
  | { kind: "NotSetUp" };

/** Whether a password is the account's current one. */
export type PasswordCheck = "Right" | "Wrong";
export const PasswordCheck = { Right: "Right", Wrong: "Wrong" } as const;

/** The `omz-server` client as seen from the token endpoint. */
export class Oidc {
  private constructor(
    readonly base: URL,
    readonly realm: string,
    private readonly secret: string,
  ) {}

  static async load(state: AppState): Promise<Oidc> {
    const sql = state.db().sql;
    const secret = await settings.get(sql, SECRET_SETTING, string);
    if (secret === undefined) throw OmzError.notReady();
    const base = baseUrl(state);
    const realm = await realmName(sql);
    return new Oidc(base, realm, secret);
  }

  async token(state: AppState, grant: readonly Pair[]): Promise<TokenSet> {
    const form: [string, string][] = [
      ["client_id", CLIENT_ID],
      ["client_secret", this.secret],
    ];
    for (const [name, value] of grant) form.push([name, value]);
    return token(state.http(), this.base, this.realm, form, tokenSet);
  }

  /** Signs in with `email` and `password`; wrong ones are 401 `invalid_credentials`. */
  async passwordGrant(state: AppState, email: string, password: string): Promise<Grant> {
    const grant: Pair[] = [
      ["grant_type", "password"],
      ["username", email],
      ["password", password],
      ["scope", "openid"],
    ];
    try {
      return { kind: "Tokens", set: await this.token(state, grant) };
    } catch (error) {
      if (isDomain(error, "invalid_credentials") && error.message === NOT_SET_UP) return { kind: "NotSetUp" };
      throw error;
    }
  }

  /** Whether `password` is the current password of the account `email`, temporary or not. */
  async checkPassword(state: AppState, email: string, password: string): Promise<PasswordCheck> {
    try {
      await this.passwordGrant(state, email, password);
      return PasswordCheck.Right;
    } catch (error) {
      if (isDomain(error, "invalid_credentials")) return PasswordCheck.Wrong;
      throw error;
    }
  }
}

/** `settings::get::<String>`: a JSON string; anything else fails as serde did. */
function string(value: unknown): string {
  return z.string().parse(value);
}

/** GET /api/keys (keys.list) */
export const keys =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const actor = actorOf(c);
    const owner = personOf(actor);
    const found = await listKeys(state.db().sql, owner);
    const roles = await ownerRoles(state, actor, owner);
    const items: KeyView[] = [];
    for (const key of found) {
      // A key whose Member or Guest scope stands for the role reaches what the role grants.
      const reach = key.role_grants ? { ...key, scopes: await withRoleGrants(state, key.scopes) } : key;
      items.push({
        id: key.id,
        name: key.name,
        scopes: key.scopes,
        created_at: key.created_at,
        last_used_at: key.last_used_at,
        follows_owner: key.follows_owner,
        cannot_reach: cannotReach(reach, roles, state.modules()),
        current: actor.data.kind === "api_key" && actor.data.key_id === key.id,
      });
    }
    return jsonResponse(Items.all(items), 200);
  };

/** Whether one of `scopes` is a permission of the module whose permissions start with `own` (`drive:`). */
function owns(scopes: readonly string[], own: string): boolean {
  return scopes.some((scope) => scope.startsWith(own));
}

/** The roles of the keys' owner now: the person's own, or the owner's when one of their keys asks. */
async function ownerRoles(state: AppState, actor: Actor, owner: string): Promise<readonly string[]> {
  if (actor.data.kind === "user") return actor.data.roles;
  return (await liveUser(state, owner))?.roles ?? [];
}

/**
 * The enabled built-in modules a key cannot reach, by name. Each came after the key was made.
 * Its owner (`roles`) holds some permission of each, and the key holds none of them.
 * A key that follows its owner, or holds `admin`, reaches every module, so its list stays empty.
 */
export function cannotReach(key: ListedKey, roles: readonly string[], modules: readonly Module[]): string[] {
  if (key.follows_owner || key.scopes.includes(ADMIN)) return [];
  const ownerIsAdmin = roles.includes(ADMIN);
  return modules
    .filter((module) => {
      const own = `${module.spec.id}:`;
      return module.isEnabled() && key.later.includes(module.spec.id) && (ownerIsAdmin || owns(roles, own)) && !owns(key.scopes, own);
    })
    .map((module) => module.spec.name)
    .toSorted(compareUtf8);
}

/** The built-in roles a key made on v0.3.0 holds the permissions of. `admin` holds everything already. */
const ROLE_SCOPES: readonly string[] = ["member", "guest"];

/** POST /api/keys (keys.create) */
export const createKey =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const body = await jsonBody(c, CreateKeySchema);
    const actor = actorOf(c);
    const owner = personOf(actor);
    const name = body.name.trim();
    if (name === "" || [...name].length > MAX_NAME) {
      throw OmzError.field("invalid_name", "name", `Use 1 to ${MAX_NAME} characters`);
    }
    const known = catalog(state);
    // Without scopes the key gets the person's roles that are scopes of this server.
    // A role that a removed module left in Keycloak is skipped.
    const scopes = body.scopes ?? held(actor).filter((scope) => BUILTIN_ROLES.includes(scope) || known.includes(scope));
    checkScopes(actor, scopes, known);
    // A person's key made without scopes follows the person: permissions added later reach it.
    const follows = body.scopes === undefined && actor.data.kind === "user";
    // A key given the Member or Guest role holds what the role grants; keys made before v0.3.0 lack the mark.
    const grants = !follows && scopes.some((scope) => ROLE_SCOPES.includes(scope));
    const stored = follows ? [...scopes, FOLLOWS_OWNER] : grants ? [...scopes, ROLE_GRANTS] : scopes;
    const key = await createApiKey(state, owner, name, stored);
    const answer: CreatedKey = { id: key.id, token: key.token, name, scopes };
    return jsonResponse(answer, 201);
  };

function held(actor: Actor): string[] {
  switch (actor.data.kind) {
    case "user":
      return [...actor.data.roles];
    case "api_key":
      return [...actor.data.scopes];
    case "anonymous":
    case "setup":
    case "local_root":
      return [];
  }
}

/** Scopes must be built-in roles or catalog permissions the actor holds itself. */
export function checkScopes(actor: Actor, scopes: readonly string[], known: readonly string[]): void {
  if (scopes.length === 0) {
    throw OmzError.field("invalid_scopes", "scopes", "Choose at least one scope");
  }
  for (const scope of scopes) {
    if (!BUILTIN_ROLES.includes(scope) && !known.includes(scope)) {
      throw OmzError.field("invalid_scopes", "scopes", `${scope} is not a scope`);
    }
    actor.require(scope);
  }
}

/** DELETE /api/keys/{id} (keys.delete) */
export const deleteKey =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const actor = actorOf(c);
    const id = pathUuid(c, "id");
    const sql = state.db().sql;
    const owner = await keyOwner(sql, id);
    if (actor.person() !== owner && !actor.can("access:admin")) {
      throw OmzError.notFound("api key");
    }
    await store.deleteKey(sql, id);
    return new Response(null, { status: 204 });
  };

/// Marks a browser that was already sent back once from a used or unknown sign-in, so it is not sent round again.
const RETRY_COOKIE = "omz_login_retry";

/// Logs when Google's address differs from the account Keycloak signed in, such as a link made before the lock.
/// It refuses nothing: the lock decides on Google's address.
function differentEmail(google: string | undefined, account: string | undefined): void {
  if (google === undefined || account === undefined || google.toLowerCase() === account.toLowerCase()) return;
  logger("omz_identity").warn("the Google account's address differs from the account's", { google, account });
}

/// What a browser gets for a sign-in whose state is used or unknown, or `undefined` for the JSON error.
/// A browser can send the same address twice (a retried or doubled navigation): the first request signs the person in,
/// the second finds the state already used. Rather than a page of JSON, the browser goes back to the app,
/// where it is either signed in already or starts a new sign-in. A second miss soon after ends with the sign-in error.
async function retrySignIn(state: AppState, request: Request): Promise<Response | undefined> {
  const navigation =
    (request.method === "GET" || request.method === "HEAD") &&
    (request.headers.get("sec-fetch-mode") === "navigate" || (request.headers.get("accept") ?? "").includes("text/html"));
  if (!navigation) return undefined;
  const cookies = (request.headers.get("cookie") ?? "").split(";").map((pair) => pair.trim());
  const again = cookies.some((pair) => pair.startsWith(`${RETRY_COOKIE}=`));
  const headers = new Headers({ "cache-control": "no-store" });
  if (!again) {
    headers.set("location", "/");
    headers.append("set-cookie", `${RETRY_COOKIE}=1; Path=${CALLBACK_PATH}; Max-Age=60; HttpOnly; Secure; SameSite=Lax`);
    return new Response(null, { status: 303, headers });
  }
  headers.append("set-cookie", `${RETRY_COOKIE}=; Path=${CALLBACK_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
  if ((await readLock(state)).enabled) {
    const unfinished = unfinishedPage(400);
    for (const cookie of headers.getSetCookie()) unfinished.headers.append("set-cookie", cookie);
    return unfinished;
  }
  headers.set("location", loginErrorTarget("invalid_login_state"));
  return new Response(null, { status: 303, headers });
}
