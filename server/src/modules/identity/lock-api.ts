//! Turning the Google-only sign-in lock on and off, and the test sign-in that must come first.

import { createHash } from "node:crypto";

import type { Context } from "hono";
import { decodeJwt } from "jose";
import { z } from "zod";

import {
  type AppState,
  type Actor,
  type Executor,
  actorOf,
  audit,
  jsonBody,
  OmzError,
  type OmzEnv,
  query,
  queryParams,
  serde,
  settings,
  type Sql,
} from "../../core/index.ts";
import { GOOGLE_SETTING } from "./bootstrap.ts";
import { begin, bool, jsonResponse, LOCKED_GOOGLE, redirectTo, withQuery } from "./flows.ts";
import { type Lock, allowedEmail, normalDomain, readLock, writeLock } from "./lock.ts";
import { lockDomain, rotateLockSecret } from "./lock-cookie.ts";
import { applyLockToKeycloak, keepGoogleTokensFor } from "./lock-kc.ts";
import { credential, hash } from "./token.ts";

const ADMIN = "access:admin";
/// Settings key of the last test sign-in: `{ session, email, at }`.
export const TEST_SETTING = "access.google_lock_test";
/// Settings key of the test sign-in in progress: `{ state, session, domains }`.
export const PENDING_SETTING = "access.google_lock_test_pending";
/// How long a test sign-in counts.
export const TEST_MS = 30 * 60 * 1000;
/// The app page with the server's sign-in settings.
export const SETTINGS_PATH = "/settings/server";

export const GoogleLockSetSchema = serde(
  z.object({
    enabled: z.boolean(),
    domains: z.array(z.string()).describe("Email domains allowed to sign in, such as example.com"),
  }),
  { name: "GoogleLockSet" },
);
export type GoogleLockSet = z.output<typeof GoogleLockSetSchema>;

export const GoogleLockTestQuerySchema = serde(
  z.object({
    domains: z.string().optional().describe("Comma separated domains to test; the stored ones when absent"),
  }),
  { name: "GoogleLockTestQuery" },
);

/// The lock as the settings page sees it.
export interface GoogleLock {
  enabled: boolean;
  domains: string[];
  google_configured: boolean;
  /// Whether the server has a domain; the lock needs one.
  has_domain: boolean;
  tested_email: string | null;
  tested_at: string | null;
}

export const TestRecordSchema = z.object({ session: z.string(), email: z.string(), at: z.string() });
export type TestRecord = z.output<typeof TestRecordSchema>;

const PendingSchema = z.object({ state: z.string(), session: z.string(), domains: z.array(z.string()) });

/// The claims of an ID token the lock reads.
export const IdClaimsSchema = z.object({
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
  hd: z.string().optional(),
});
export type IdClaims = z.output<typeof IdClaimsSchema>;

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/// The hash of the caller's session token, or undefined without a session.
export function sessionHash(headers: Headers): string | undefined {
  const found = credential(headers);
  return found.kind === "Session" ? sha256(found.token) : undefined;
}

/// The email claims of an ID token; empty when there is none or it cannot be read.
export function idClaims(idToken: string | undefined): IdClaims {
  if (idToken === undefined) return {};
  try {
    const parsed = IdClaimsSchema.safeParse(decodeJwt(idToken));
    return parsed.success ? parsed.data : {};
  } catch {
    return {};
  }
}

/// Whether the lock lets the person of these claims in.
export function lockAllows(lock: Lock, found: IdClaims): boolean {
  return allowedEmail(lock, found.email, found.email_verified, found.hd);
}

async function googleConfigured(sql: Sql): Promise<boolean> {
  return (await settings.get(sql, GOOGLE_SETTING, bool)) ?? false;
}

async function view(state: AppState): Promise<GoogleLock> {
  const sql = state.db().sql;
  const lock = await readLock(state);
  const tested = await settings.get(sql, TEST_SETTING, TestRecordSchema);
  return {
    enabled: lock.enabled,
    domains: lock.domains,
    google_configured: await googleConfigured(sql),
    has_domain: (await lockDomain(state)) !== undefined,
    tested_email: tested?.email ?? null,
    tested_at: tested?.at ?? null,
  };
}

function requireAdmin(actor: Actor): void {
  actor.require(ADMIN);
}

function cleanDomains(domains: readonly string[]): string[] {
  return [...new Set(domains.map(normalDomain).filter((domain) => domain !== ""))];
}

function googleUnavailable(): OmzError {
  return OmzError.domain(
    409,
    "google_unavailable",
    "Google sign-in is not set up on this server",
    "Set up Google sign-in first.",
  );
}

/// GET /api/v1/access/google-lock (access.google_lock_get)
export const lockGet =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    requireAdmin(actorOf(c));
    return jsonResponse(await view(state), 200);
  };

/// PUT /api/v1/access/google-lock (access.google_lock_set)
export const lockSet =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    const actor = actorOf(c);
    requireAdmin(actor);
    const body = await jsonBody(c, GoogleLockSetSchema);
    const sql = state.db().sql;
    const domains = cleanDomains(body.domains);
    const lock: Lock = { enabled: body.enabled, domains };
    if (lock.enabled) {
      if (!(await googleConfigured(sql))) throw googleUnavailable();
      // The lock cookie reaches every host of the domain; a server on an IP address has none.
      if ((await lockDomain(state)) === undefined) {
        throw OmzError.domain(409, "google_lock_needs_domain", "Give the server a domain first", "Set a domain under Settings, Server.");
      }
      if (domains.length === 0) throw OmzError.field("invalid_domains", "domains", "Add at least one domain");
      const tested = await settings.get(sql, TEST_SETTING, TestRecordSchema);
      if (!testCounts(tested, sessionHash(c.req.raw.headers), lock, Date.now())) {
        throw OmzError.domain(
          409,
          "google_lock_untested",
          "Test Google sign-in with an allowed address first",
          "Run the test sign-in, then turn the lock on.",
        );
      }
    }
    await sql.begin(async (tx) => {
      await writeLock(tx, lock);
      // Turning the lock on signs out every other browser session, so everyone comes back through Google.
      // API keys stay valid.
      if (lock.enabled) await signOutOthers(tx, c.req.raw.headers);
      // Turning it off ends every lock cookie.
      else await rotateLockSecret(tx);
      const action = lock.enabled ? "access.google_lock_on" : "access.google_lock_off";
      await audit.record(tx, actor, action, "setting:access.google_lock", { domains });
    });
    await applyLockToKeycloak(state, lock);
    return jsonResponse(await view(state), 200);
  };

/// Deletes every session except the caller's.
async function signOutOthers(tx: Executor, headers: Headers): Promise<void> {
  const found = credential(headers);
  const keep = found.kind === "Session" ? hash(found.token) : Buffer.alloc(0);
  await query(() => tx.unsafe("DELETE FROM omz.access_sessions WHERE token_hash <> $1", [keep]));
}

/// Whether a recorded test sign-in lets this session turn `lock` on at `now`.
export function testCounts(tested: TestRecord | undefined, session: string | undefined, lock: Lock, now: number): boolean {
  if (tested === undefined || session === undefined || tested.session !== session) return false;
  const at = Date.parse(tested.at);
  if (Number.isNaN(at) || now - at > TEST_MS || at - now > TEST_MS) return false;
  // Google vouched for the address at the test (verified, of its domain's Workspace): only its domain is compared here.
  const domain = tested.email.slice(tested.email.lastIndexOf("@") + 1);
  return allowedEmail(lock, tested.email, true, domain);
}

/// GET /api/v1/access/google-lock/test (access.google_lock_test)
export const lockTest =
  (state: AppState) =>
  async (c: Context<OmzEnv>): Promise<Response> => {
    requireAdmin(actorOf(c));
    const asked = queryParams(c, GoogleLockTestQuerySchema);
    const session = sessionHash(c.req.raw.headers);
    if (session === undefined) {
      throw OmzError.domain(409, "session_required", "Sign in from the browser to test", "Open the settings page in a browser.");
    }
    const sql = state.db().sql;
    if (!(await googleConfigured(sql))) throw googleUnavailable();
    const domains = asked.domains === undefined ? (await readLock(state)).domains : cleanDomains(asked.domains.split(","));
    const headers = c.req.raw.headers;
    // The test is checked on Google's own claims, as every sign-in under the lock is.
    await keepGoogleTokensFor(state);
    const url = await begin(state, headers, { kind: "Login", returnTo: SETTINGS_PATH }, [["kc_idp_hint", "google"], ...LOCKED_GOOGLE]);
    const loginState = new URL(url).searchParams.get("state") ?? "";
    await settings.set(sql, PENDING_SETTING, { state: sha256(loginState), session, domains });
    return new Response(null, { status: 302, headers: { location: url, "cache-control": "no-store" } });
  };

/// The test in progress for `loginState`, taken so it is used once; undefined when this is no test.
export async function takeLockTest(
  sql: Sql,
  loginState: string,
): Promise<{ session: string; domains: string[] } | undefined> {
  const pending = await settings.get(sql, PENDING_SETTING, PendingSchema.nullable());
  if (pending === undefined || pending === null || pending.state !== sha256(loginState)) return undefined;
  await settings.set(sql, PENDING_SETTING, null);
  return { session: pending.session, domains: pending.domains };
}

/// Records a finished test sign-in when its email is allowed and sends the browser back to the settings page.
export async function finishLockTest(
  sql: Sql,
  test: { session: string; domains: string[] },
  found: IdClaims | undefined,
): Promise<Response> {
  const lock: Lock = { enabled: true, domains: test.domains };
  if (found === undefined || found.email === undefined || !lockAllows(lock, found)) {
    return redirectTo(withQuery(SETTINGS_PATH, "google_lock_test", "refused"));
  }
  const record: TestRecord = { session: test.session, email: found.email, at: new Date().toISOString() };
  await settings.set(sql, TEST_SETTING, record);
  return redirectTo(withQuery(SETTINGS_PATH, "google_lock_test", "ok"));
}
