import { afterAll, expect, mock, test } from "bun:test";
import { Hono } from "hono";

import { Actor, type AppState, Config, onError, type OmzEnv, settings } from "../../core/index.ts";
import { GOOGLE_SETTING } from "./bootstrap.ts";
import * as http from "./http.ts";
import { allowedEmail, forgetLock, type Lock, readLock, refusalPage, writeLock } from "./lock.ts";
import {
  PENDING_SETTING,
  TEST_MS,
  TEST_SETTING,
  type TestRecord,
  finishLockTest,
  idClaims,
  lockAllows,
  lockGet,
  lockSet,
  sha256,
  takeLockTest,
  testCounts,
} from "./lock-api.ts";
import { TempDb, state } from "./testing.ts";
import { hash as sha256Bytes } from "./token.ts";

const SESSION = "omz_s_test-session";
const COOKIE = `omz_session=${SESSION}`;

/// The lock routes and providers, called as an admin with a session cookie.
function lockApp(st: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.onError(onError);
  app.use("*", async (c, next) => {
    c.set("actor", Actor.user({ id: "0190a000-0000-7000-8000-000000000001", email: "a@example.com", roles: ["admin"] }));
    await next();
  });
  app.get("/lock", lockGet(st));
  app.put("/lock", lockSet(st));
  app.get("/providers", http.providers(st));
  return app;
}

function put(app: Hono<OmzEnv>, body: unknown): Promise<Response> {
  return Promise.resolve(
    app.request("/lock", {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: COOKIE },
      body: JSON.stringify(body),
    }),
  );
}

function part(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/// An unsigned token with `payload` as its claims.
function jwt(payload: object): string {
  return `${part({ alg: "none" })}.${part(payload)}.sig`;
}

/// What the API asked Keycloak to apply; Keycloak itself is tested in lock-kc.test.ts.
const applied: boolean[] = [];
/// Once this file is done, the real Keycloak calls answer again: the mocked module stays for the whole process.
let mocked = true;
const realKc = await import("./lock-kc.ts");
const realApply = realKc.applyLockToKeycloak;
const realKeep = realKc.keepGoogleTokensFor;
await mock.module("./lock-kc.ts", () => ({
  ...realKc,
  applyLockToKeycloak: (st: AppState, lock: Lock) => {
    if (!mocked) return realApply(st, lock);
    applied.push(lock.enabled);
    return Promise.resolve();
  },
  keepGoogleTokensFor: (st: AppState) => (mocked ? Promise.resolve() : realKeep(st)),
}));
afterAll(() => {
  mocked = false;
});

async function withState(run: (st: AppState) => Promise<void>, domain: string | null = "omz.example.com"): Promise<void> {
  await using db = await TempDb.create();
  if (db === null) return;
  forgetLock();
  const config = Config.default();
  if (domain !== null) config.domain = domain;
  const st = await state(config, db);
  try {
    await run(st);
  } finally {
    forgetLock();
  }
}

test("allowedEmail refuses a wrong domain, an unverified address and an hd mismatch", () => {
  const lock = { enabled: true, domains: ["example.com"] };
  expect(allowedEmail(lock, "a@example.com", true, "example.com")).toBe(true);
  expect(allowedEmail(lock, "a@EXAMPLE.com", true, "Example.com")).toBe(true);
  // Without Google's hosted domain (an account outside the Workspace) the address alone is not enough.
  expect(allowedEmail(lock, "a@example.com", true)).toBe(false);
  expect(allowedEmail(lock, "a@other.org", true, "other.org")).toBe(false);
  expect(allowedEmail(lock, "a@example.com", false, "example.com")).toBe(false);
  expect(allowedEmail(lock, "a@example.com", undefined, "example.com")).toBe(false);
  expect(allowedEmail(lock, "a@example.com", true, "other.org")).toBe(false);
  expect(allowedEmail(lock, undefined, true, "example.com")).toBe(false);
});

test("the ID token claims decide the lock", () => {
  const lock = { enabled: true, domains: ["example.com"] };
  expect(lockAllows(lock, idClaims(jwt({ email: "a@example.com", email_verified: true, hd: "example.com" })))).toBe(true);
  expect(lockAllows(lock, idClaims(jwt({ email: "a@example.com", email_verified: true })))).toBe(false);
  expect(lockAllows(lock, idClaims(jwt({ email: "a@example.com", email_verified: false })))).toBe(false);
  expect(lockAllows(lock, idClaims(jwt({ email: "a@example.com", email_verified: true, hd: "x.org" })))).toBe(false);
  expect(lockAllows(lock, idClaims(undefined))).toBe(false);
  expect(lockAllows(lock, idClaims("not a token"))).toBe(false);
});

test("the refusal page names no product", async () => {
  const response = refusalPage();
  expect(response.status).toBe(403);
  const text = (await response.text()).toLowerCase();
  for (const word of ["omegastar", "omz", "omzero"]) expect(text.includes(word)).toBe(false);
});

test("a test counts only for this session, within 30 minutes, for an allowed address", () => {
  const lock = { enabled: true, domains: ["example.com"] };
  const now = Date.now();
  const record: TestRecord = { session: sha256(SESSION), email: "a@example.com", at: new Date(now).toISOString() };
  expect(testCounts(record, sha256(SESSION), lock, now)).toBe(true);
  expect(testCounts(record, sha256("other"), lock, now)).toBe(false);
  expect(testCounts(record, undefined, lock, now)).toBe(false);
  expect(testCounts(undefined, sha256(SESSION), lock, now)).toBe(false);
  expect(testCounts(record, sha256(SESSION), lock, now + TEST_MS + 1000)).toBe(false);
  expect(testCounts(record, sha256(SESSION), { enabled: true, domains: ["other.org"] }, now)).toBe(false);
});

test("google_lock_set refuses without Google, without domains and without a test", async () => {
  await withState(async (st) => {
    const app = lockApp(st);
    const sql = st.db().sql;
    let response = await put(app, { enabled: true, domains: ["example.com"] });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("google_unavailable");

    await settings.set(sql, GOOGLE_SETTING, true);
    response = await put(app, { enabled: true, domains: [" "] });
    expect(response.status).toBe(400);
    const invalid = (await response.json()) as { error: { fields?: Record<string, string> } };
    expect(Object.keys(invalid.error.fields ?? {})).toEqual(["domains"]);

    response = await put(app, { enabled: true, domains: ["example.com"] });
    expect(response.status).toBe(409);
    const untested = (await response.json()) as { error: { code: string; message: string } };
    expect(untested.error.code).toBe("google_lock_untested");
    expect(untested.error.message).toBe("Test Google sign-in with an allowed address first");
    expect((await readLock(st)).enabled).toBe(false);
  });
});

test("google_lock_get and google_lock_set after a test sign-in, and providers follow the lock", async () => {
  await withState(async (st) => {
    const app = lockApp(st);
    const sql = st.db().sql;
    await settings.set(sql, GOOGLE_SETTING, true);

    let providers = (await (await app.request("/providers")).json()) as http.Providers;
    expect(providers.password).toBe(true);
    expect(providers.google).toBe(true);

    // A test sign-in in progress, finished with an allowed address.
    await settings.set(sql, PENDING_SETTING, { state: sha256("login-state"), session: sha256(SESSION), domains: ["example.com"] });
    expect(await takeLockTest(sql, "other-state")).toBeUndefined();
    const pending = await takeLockTest(sql, "login-state");
    expect(pending).toEqual({ session: sha256(SESSION), domains: ["example.com"] });
    expect(await takeLockTest(sql, "login-state")).toBeUndefined();
    const refused = await finishLockTest(sql, pending ?? { session: "", domains: [] }, { email: "a@other.org", email_verified: true, hd: "other.org" });
    expect(refused.headers.get("location")).toBe("/settings/server?google_lock_test=refused");
    const done = await finishLockTest(sql, pending ?? { session: "", domains: [] }, { email: "a@example.com", email_verified: true, hd: "example.com" });
    expect(done.headers.get("location")).toBe("/settings/server?google_lock_test=ok");
    expect(await settings.get(sql, TEST_SETTING)).toBeDefined();

    // Another browser session, signed out when the lock goes on; the caller's stays.
    await sql.unsafe(
      "INSERT INTO omz.access_sessions (id, token_hash, user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      ["0190a000-0000-7000-8000-0000000000aa", sha256Bytes("omz_s_other"), "0190a000-0000-7000-8000-000000000002"],
    );
    await sql.unsafe(
      "INSERT INTO omz.access_sessions (id, token_hash, user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 day')",
      ["0190a000-0000-7000-8000-0000000000ab", sha256Bytes(SESSION), "0190a000-0000-7000-8000-000000000001"],
    );
    let response = await put(app, { enabled: true, domains: ["Example.com", "@example.com"] });
    expect(response.status).toBe(200);
    const on = (await response.json()) as Record<string, unknown>;
    expect(on).toMatchObject({ enabled: true, domains: ["example.com"], google_configured: true, has_domain: true, tested_email: "a@example.com" });
    expect(typeof on["tested_at"]).toBe("string");

    const left = await sql.unsafe("SELECT id FROM omz.access_sessions");
    expect(left.map((row) => row["id"])).toEqual(["0190a000-0000-7000-8000-0000000000ab"]);

    response = await app.request("/lock", { headers: { cookie: COOKIE } });
    expect(((await response.json()) as { enabled: boolean }).enabled).toBe(true);

    forgetLock();
    providers = (await (await app.request("/providers")).json()) as http.Providers;
    expect(providers).toEqual({ password: false, google: true, passkey: false });

    const audits = await sql.unsafe("SELECT action FROM omz.audit_log WHERE action LIKE 'access.google_lock%'");
    expect(audits.map((row) => row["action"])).toEqual(["access.google_lock_on"]);

    response = await put(app, { enabled: false, domains: [] });
    expect(response.status).toBe(200);
    expect(applied).toEqual([true, false]);
    forgetLock();
    providers = (await (await app.request("/providers")).json()) as http.Providers;
    expect(providers.password).toBe(true);
    await writeLock(sql, { enabled: false, domains: [] });
  });
});

test("google_lock_set refuses to turn on without a domain", async () => {
  await withState(async (st) => {
    const app = lockApp(st);
    await settings.set(st.db().sql, GOOGLE_SETTING, true);
    const response = await put(app, { enabled: true, domains: ["example.com"] });
    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("google_lock_needs_domain");
  }, null);
});
