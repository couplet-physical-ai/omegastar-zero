//! Browser round trips through Keycloak: passkey sign-in, passkey registration, and handoffs, where
//! the system browser signs in for a desktop, mobile or command-line app that polls for the result.

import type { Context } from "hono";
import { z } from "zod";

import {
  Actor,
  type AppState,
  actorOf,
  jsonBody,
  OmzError,
  type OmzEnv,
  pathUuid,
  queryParams,
  serde,
  settings,
  type Sql,
} from "../../core/index.ts";
import { type Me, forgetUser, me, userInfo } from "./auth.ts";
import { CALLBACK_PATH, GOOGLE_SETTING, PASSKEY_SETTING, publicUrl } from "./bootstrap.ts";
import { CLIENT_ID, realmName } from "./kc.ts";
import { readLock } from "./lock.ts";
import {
  type Flow,
  type LoginState,
  claimHandoff,
  createHandoff,
  createSession,
  finishHandoff,
  openHandoff,
  saveLoginState,
} from "./store.ts";
import { pkceChallenge, randomToken, sessionCookie } from "./token.ts";

/** Keycloak's application-initiated action that registers a passkey. */
export const REGISTER_ACTION = "webauthn-register-passwordless";
const NO_DOMAIN = "no_domain";

/** A query or form parameter: name and value. */
export type Pair = readonly [string, string];

/** A new session: the token is also set as the `omz_session` cookie. */
export interface LoginAnswer {
  session: string;
  user: Me;
}

// ---- responses, as axum builds them ----

/** `Json(value)` with `status`, then the header parts the Rust tuple added after it. */
export function jsonResponse(value: unknown, status: number, extra: Pair[] = []): Response {
  const headers = new Headers();
  headers.set("content-type", "application/json");
  for (const [name, text] of extra) headers.append(name, text);
  return new Response(JSON.stringify(value), { status, headers });
}

/**
 * `Redirect::to(location)`: 303 with `Location` and no body, then the header parts the Rust tuple added.
 * A location `HeaderValue` refuses (control characters) is axum's 500 `failed to parse header value`.
 * The location goes out as its UTF-8 bytes, as `HeaderValue` sent it.
 */
export function redirectTo(location: string, extra: Pair[] = []): Response {
  const headers = new Headers();
  let status = 303;
  let body: string | null = null;
  if (someCode(location, (code) => (code < 0x20 && code !== 0x09) || code === 0x7f)) {
    status = 500;
    body = "failed to parse header value";
    headers.set("content-type", "text/plain; charset=utf-8");
  } else {
    headers.set("location", Buffer.from(location, "utf8").toString("latin1"));
  }
  for (const [name, text] of extra) headers.append(name, text);
  return new Response(body, { status, headers });
}

/** Whether a UTF-16 code unit of `text` matches `test`. */
function someCode(text: string, test: (code: number) => boolean): boolean {
  for (let i = 0; i < text.length; i += 1) {
    if (test(text.charCodeAt(i))) return true;
  }
  return false;
}

/** `char::is_control`: the Cc category, U+0000 to U+001F and U+007F to U+009F. */
function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/** The person behind `actor`, as `actor.person().ok_or(Error::Unauthorized)?`. */
export function personOf(actor: Actor): string {
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  return person;
}

/** [`Me`] with its keys in the Rust struct's field order. */
export function meBody(user: Me): Me {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    roles: user.roles,
    permissions: user.permissions,
    photo_url: user.photo_url,
  };
}

/** `settings::get::<Option<String>>`: a string or null; anything else fails as serde did. */
function stringOrNull(value: unknown): string | null {
  return z.string().nullable().parse(value);
}

/** `settings::get::<bool>`: a JSON boolean; anything else fails as serde did. */
export function bool(value: unknown): boolean {
  return z.boolean().parse(value);
}

/** Starts a session for `user` and answers with it, as every sign-in does. */
export async function signIn(state: AppState, user: string): Promise<Response> {
  const session = await createSession(state, user);
  forgetUser(user);
  const info = await userInfo(state, user);
  const actor = Actor.user({ id: user, email: info.email, roles: info.roles });
  const answer: LoginAnswer = { session, user: meBody(await me(state, actor)) };
  const cookie = sessionCookie(session);
  return jsonResponse(answer, 200, [["set-cookie", cookie]]);
}

/** Why passkeys are off, or `undefined` when Keycloak has them on for the server's domain. */
export async function passkeysUnavailable(sql: Sql): Promise<string | undefined> {
  const rpId = await settings.get(sql, PASSKEY_SETTING, stringOrNull);
  return rpId === undefined || rpId === null ? NO_DOMAIN : undefined;
}

function passkeysOff(reason: string): OmzError {
  return OmzError.domain(
    409,
    "passkeys_unavailable",
    `passkeys are not available on this server (${reason})`,
    "Browsers allow passkeys only on a domain name. Give the server a domain, then try again.",
  );
}

/** `raw` when it is a path in this app, such as `/settings/security?tab=1`; never another site. */
export function appPath(raw: string): string {
  const path = raw.trim();
  const inside =
    path.startsWith("/") && !path.startsWith("//") && !path.includes("\\") && !someCode(path, isControl);
  if (inside) return path;
  throw OmzError.badRequest("invalid_return", "return must be a path in the app, starting with a single /");
}

/** The Keycloak authorization URL for the browser at `pub`, with PKCE and `extra` parameters. */
export function authUrl(pub: string, realm: string, state: string, login: LoginState, extra: readonly Pair[]): string {
  let url: URL;
  try {
    url = new URL(pub);
  } catch (error) {
    // The wording is the URL parser's own (Rust printed the url crate's `ParseError`).
    throw OmzError.badRequest("invalid_url", `invalid public URL ${pub}: ${error instanceof Error ? error.message : String(error)}`);
  }
  url.pathname = `/kc/realms/${realm}/protocol/openid-connect/auth`;
  const pairs: Pair[] = [
    ["client_id", CLIENT_ID],
    ["response_type", "code"],
    ["scope", "openid"],
    ["redirect_uri", login.redirectUri],
    ["state", state],
    ["code_challenge", pkceChallenge(login.verifier)],
    ["code_challenge_method", "S256"],
    ...extra,
  ];
  const encoded = new URLSearchParams(pairs as [string, string][]).toString();
  // `query_pairs_mut` appends to the query as it is: `?` when there is none, `&` after a non-empty one.
  const href = url.href;
  const hashAt = href.indexOf("#");
  const base = hashAt === -1 ? href : href.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : href.slice(hashAt);
  const queryAt = base.indexOf("?");
  let joined: string;
  if (queryAt === -1) joined = `${base}?${encoded}`;
  else if (queryAt === base.length - 1) joined = `${base}${encoded}`;
  else joined = `${base}&${encoded}`;
  return `${joined}${fragment}`;
}

/** The server's public URL, else `https://<host>` from the host the browser used. */
export async function origin(state: AppState, sql: Sql, headers: Headers): Promise<string> {
  const found = (await publicUrl(state, sql)) ?? requestOrigin(headers);
  if (found === undefined) {
    throw OmzError.badRequest("no_public_url", "the server does not know its public URL");
  }
  return found;
}

/** The URL people open the server at: its public URL, else `https://<host>` from this request. */
export async function publicOrigin(state: AppState, headers: Headers): Promise<string> {
  return origin(state, state.db().sql, headers);
}

/** `https://<host>` from `X-Forwarded-Host`, else `Host`; none when the header is not visible ASCII. */
export function requestOrigin(headers: Headers): string | undefined {
  const host = headers.get("x-forwarded-host") ?? headers.get("host");
  if (host === null || !/^[\t\u0020-\u007e]*$/.test(host)) return undefined;
  return `https://${host}`;
}

/** Saves a round trip for `flow` and returns the Keycloak URL that starts it. */
export async function begin(state: AppState, headers: Headers, flow: Flow, extra: readonly Pair[]): Promise<string> {
  const sql = state.db().sql;
  const pub = await origin(state, sql, headers);
  const redirectUri = `${pub}${CALLBACK_PATH}`;
  const verifier = randomToken("");
  const loginState = randomToken("");
  const login: LoginState = { verifier, redirectUri, flow };
  await saveLoginState(sql, loginState, login);
  const realm = await realmName(sql);
  return authUrl(pub, realm, loginState, login, extra);
}

/** `?return=` of the browser sign-in starts. */
export const ReturnQuerySchema = serde(
  z.object({
    return: z.string().optional().describe("App path to land on afterwards, `/` by default"),
  }),
  { name: "ReturnQuery" },
);
export type ReturnQuery = z.output<typeof ReturnQuerySchema>;
export const ReturnQuery = {
  /** The `return` path, checked with [`appPath`]. */
  appPath(query: ReturnQuery): string | undefined {
    return query.return === undefined ? undefined : appPath(query.return);
  },
};

/** GET /api/auth/passkey/start (auth.passkey_start) */
export const passkeyStart =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const query = queryParams(c, ReturnQuerySchema);
    const returnTo = ReturnQuery.appPath(query);
    if ((await passkeysUnavailable(state.db().sql)) !== undefined) {
      return redirectTo(loginErrorTarget("passkeys_unavailable"));
    }
    const url = await begin(state, c.req.raw.headers, { kind: "Login", returnTo }, PASSKEY_PROMPT);
    return redirectTo(url);
  };

export const RegisterPasskeySchema = serde(
  z.object({
    return: z
      .string()
      .optional()
      .describe(
        "App path the browser lands on afterwards, with `?passkey=added|cancelled|error|wrong_account`.\n" +
          "Without it the browser shows a page saying to return to the app.",
      )
      .meta({ type: ["string", "null"] }),
  }),
  { name: "RegisterPasskey" },
);
export type RegisterPasskey = z.output<typeof RegisterPasskeySchema>;

/** Where to send the browser to add a passkey. */
export interface RegisterUrl {
  url: string;
}

/** POST /api/me/passkeys/register (me.passkey_register) */
export const passkeyRegister =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const body = await jsonBody(c, RegisterPasskeySchema);
    const person = personOf(actorOf(c));
    const returnTo = body.return === undefined ? undefined : appPath(body.return);
    const reason = await passkeysUnavailable(state.db().sql);
    if (reason !== undefined) throw passkeysOff(reason);
    const email = (await userInfo(state, person)).email;
    const flow: Flow = { kind: "Register", person, returnTo };
    const extra: Pair[] = [
      ["kc_action", REGISTER_ACTION],
      ["login_hint", email],
    ];
    const url = await begin(state, c.req.raw.headers, flow, extra);
    const answer: RegisterUrl = { url };
    return jsonResponse(answer, 200);
  };

/** Asks Keycloak for the sign-in page even when the browser still has a Keycloak session. */
export const PASSKEY_PROMPT: readonly Pair[] = [["prompt", "login"]];
const GOOGLE_HINT: readonly Pair[] = [["kc_idp_hint", "google"]];
/**
 * Every Google sign-in while the lock is on goes to Google, with its account chooser.
 * `max_age=0` makes Keycloak sign the person in again, even when the browser still has a Keycloak session.
 * That is so after signing out. Keycloak counts whole seconds, so it applies from one second after the last sign-in.
 * Keycloak keeps `max_age` to itself and passes `prompt` on to Google.
 */
export const LOCKED_GOOGLE: readonly Pair[] = [
  ["prompt", "select_account"],
  ["max_age", "0"],
];

/** How the system browser signs in for a handoff. */
export type Method = "passkey" | "google";
export const Method = {
  Passkey: "passkey",
  Google: "google",
  asStr(method: Method): string {
    return method;
  },
  /**
   * Extra sign-in parameters. A passkey sign-in always runs the ceremony, even when an earlier
   * Keycloak session in the same browser outlived the app's.
   */
  extra(method: string): readonly Pair[] {
    return method === "google" ? GOOGLE_HINT : PASSKEY_PROMPT;
  },
} as const;

/** The body of `auth.handoff_create`; `method` is a unit-variant enum, `"passkey"` or the map form `{"passkey": null}`. */
export const CreateHandoffSchema = serde(
  z.object({
    method: z
      .enum(["passkey", "google"])
      .meta({ id: "Method", description: "How the system browser signs in for a handoff." }),
  }),
  { name: "CreateHandoff" },
);
export type CreateHandoff = z.output<typeof CreateHandoffSchema>;

/** A sign-in for another app to finish in the system browser. The poll token is shown only here. */
export interface Handoff {
  id: string;
  /** Open this in the system browser. */
  url: string;
  /** Send it to `auth.handoff_claim`; keep it secret. */
  poll_token: string;
  expires_at: string;
}

/** POST /api/auth/handoff (auth.handoff_create) */
export const handoffCreate =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const body: CreateHandoff = await jsonBody(c, CreateHandoffSchema);
    const sql = state.db().sql;
    switch (body.method) {
      case "passkey": {
        const reason = await passkeysUnavailable(sql);
        if (reason !== undefined) throw passkeysOff(reason);
        break;
      }
      case "google": {
        const google = await settings.get(sql, GOOGLE_SETTING, bool);
        if (google !== true) {
          throw OmzError.domain(
            409,
            "google_unavailable",
            "Google sign-in is not set up on this server",
            "An admin can set it up under Settings.",
          );
        }
        break;
      }
    }
    const pub = await origin(state, sql, c.req.raw.headers);
    const handoff = await createHandoff(sql, Method.asStr(body.method));
    const answer: Handoff = {
      id: handoff.id,
      url: `${pub}/api/auth/handoff/${handoff.id}/open`,
      poll_token: handoff.pollToken,
      expires_at: handoff.expiresAt,
    };
    return jsonResponse(answer, 201);
  };

/** GET /api/auth/handoff/{id}/open (auth.handoff_open) */
export const handoffOpen =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const id = pathUuid(c, "id");
    const method = await openHandoff(state.db().sql, id);
    if (method === undefined) {
      return page(410, "This sign-in link expired", "Start signing in again in the app.");
    }
    // While locked, Google shows its account chooser, so a refused person can pick another account.
    const locked = method === "google" && (await readLock(state)).enabled;
    const extra = locked ? [...Method.extra(method), ...LOCKED_GOOGLE] : Method.extra(method);
    const url = await begin(state, c.req.raw.headers, { kind: "Handoff", id }, extra);
    return redirectTo(url);
  };

export const ClaimHandoffSchema = serde(
  z.object({
    poll_token: z.string(),
  }),
  { name: "ClaimHandoff" },
);
export type ClaimHandoff = z.output<typeof ClaimHandoffSchema>;

/** The browser has not finished signing in yet. */
export interface Pending {
  /** Always `pending`. */
  status: "pending";
}

/** POST /api/auth/handoff/{id}/claim (auth.handoff_claim) */
export const handoffClaim =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const id = pathUuid(c, "id");
    const body = await jsonBody(c, ClaimHandoffSchema);
    const claim = await claimHandoff(state.db().sql, id, body.poll_token);
    switch (claim.kind) {
      case "Unknown":
        throw OmzError.notFound("handoff");
      case "Expired":
        throw OmzError.domain(410, "handoff_expired", "this sign-in expired", "Start signing in again.");
      case "Pending": {
        const pending: Pending = { status: "pending" };
        return jsonResponse(pending, 202);
      }
      case "Done":
        return signIn(state, claim.person);
    }
  };

/** How a round trip came back from Keycloak. */
export type Outcome =
  /** Signed in as this Keycloak user; `action` is `kc_action_status` for registrations. */
  | { kind: "SignedIn"; user: string; action?: string | undefined }
  /** Keycloak sent an OAuth error, such as `access_denied`, or no code. */
  | { kind: "Failed"; error: string };

/** Finishes the round trip saved for `flow`. */
export async function finish(state: AppState, flow: Flow, outcome: Outcome): Promise<Response> {
  switch (flow.kind) {
    case "Login": {
      if (outcome.kind === "SignedIn") {
        const session = await createSession(state, outcome.user);
        const target = flow.returnTo ?? "/";
        return redirectTo(target, [["set-cookie", sessionCookie(session)]]);
      }
      return redirectTo(loginErrorTarget(outcome.error));
    }
    case "Register": {
      const result = registrationResult(flow.person, outcome);
      return flow.returnTo !== undefined
        ? redirectTo(withQuery(flow.returnTo, "passkey", result))
        : registrationPage(result);
    }
    case "Handoff": {
      // A round trip that did not finish leaves the handoff open, so the app can open the sign-in again.
      if (outcome.kind === "Failed") {
        return page(200, "Sign-in did not finish", "Return to the app and try again.");
      }
      if (await finishHandoff(state.db().sql, flow.id, outcome.user)) {
        return page(200, "You are signed in", "Return to the app; it continues on its own. You can close this tab.");
      }
      return page(410, "This sign-in link expired", "Start signing in again in the app.");
    }
  }
}

/** `added`, `cancelled`, `error` or `wrong_account`, from what Keycloak reported. */
export function registrationResult(person: string, outcome: Outcome): string {
  if (outcome.kind === "Failed") return "error";
  if (outcome.user !== person) return "wrong_account";
  switch (outcome.action) {
    case "success":
      return "added";
    case "cancelled":
      return "cancelled";
    default:
      return "error";
  }
}

function registrationPage(result: string): Response {
  const [title, text] = registrationWords(result);
  return page(200, title, text);
}

/** The title and text of the page that ends a passkey registration with `result`. */
export function registrationWords(result: string): [string, string] {
  switch (result) {
    case "added":
      return ["Passkey added", "Return to the app. You can close this tab."];
    case "cancelled":
      return ["No passkey was added", "Return to the app to try again."];
    case "wrong_account":
      return [
        "Signed in as someone else",
        "The passkey went to the account signed in on this browser. Sign out of it and try again.",
      ];
    default:
      return ["The passkey was not added", "Return to the app and try again."];
  }
}

/** `path` with `key=value` added to its query. */
export function withQuery(path: string, key: string, value: string): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${key}=${value}`;
}

/** Where a failed browser sign-in lands: the app, told the OAuth error code. */
export function loginErrorTarget(error: string | undefined): string {
  const code = [...(error ?? "missing_code")].filter((c) => /^[A-Za-z0-9_]$/.test(c)).join("");
  return `/?login_error=${code}`;
}

/** A small page for the browser at the end of a round trip that has no app page to return to. */
export function page(status: number, title: string, text: string): Response {
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;` +
    `display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1c}` +
    `main{max-width:28rem;padding:2rem}h1{font-size:1.4rem;margin:0 0 .5rem}` +
    `@media (prefers-color-scheme:dark){body{background:#151515;color:#ececec}}</style></head>` +
    `<body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } });
}
