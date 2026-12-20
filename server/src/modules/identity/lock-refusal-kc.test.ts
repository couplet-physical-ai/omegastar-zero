// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set; skipped otherwise.
// Google is a small OpenID provider served by the test on 127.0.0.1, which the native Keycloak reaches.
// Each test signs in through Keycloak under the lock, then undoes the sign-in as a refusal would.

import { expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import type { AppState } from "../../core/index.ts";
import { Config, Secret, settings } from "../../core/index.ts";
import { bootstrap, CALLBACK_PATH, PUBLIC_URL_SETTING } from "./bootstrap.ts";
import { spec } from "./index.ts";
import { Enabled, Keycloak, PasswordKind, REALM_SETTING } from "./kc.ts";
import { forgetLock, writeLock } from "./lock.ts";
import { applyLockToKeycloak } from "./lock-kc.ts";
import { undoRefusedSignIn } from "./lock-refusal.ts";
import { app, people, stateWith, TempDb } from "./testing.ts";

const CLIENT = "fake-google-client";

function config(): Config | undefined {
  const url = process.env["OMZ_TEST_KEYCLOAK_URL"];
  const user = process.env["OMZ_TEST_KEYCLOAK_ADMIN_USER"];
  const password = process.env["OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD"];
  if (url === undefined || user === undefined || password === undefined) return undefined;
  const made = Config.default();
  made.keycloak = { url, adminUser: user, adminPassword: new Secret(password) };
  return made;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

interface Person {
  sub: string;
  email: string;
  verified: boolean;
  /// Google's hosted-domain claim: the Workspace the account belongs to.
  hd?: string;
}

interface Provider {
  base: string;
  /// The query of every `/auth` request, in order.
  asked: URLSearchParams[];
  stop: () => void;
}

/// A Google stand-in: sends the browser straight back with a code naming `who`, and answers tokens for it.
async function fakeProvider(who: Person): Promise<Provider> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const nonces = new Map<string, string>();
  const asked: URLSearchParams[] = [];
  const claims = {
    sub: who.sub,
    email: who.email,
    email_verified: who.verified,
    ...(who.hd === undefined ? {} : { hd: who.hd }),
    name: "Some Person",
    given_name: "Some",
    family_name: "Person",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const base = url.origin;
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/auth`,
          token_endpoint: `${base}/token`,
          userinfo_endpoint: `${base}/userinfo`,
          jwks_uri: `${base}/jwks`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      if (url.pathname === "/auth") {
        asked.push(new URLSearchParams(url.searchParams));
        const code = crypto.randomUUID();
        nonces.set(code, url.searchParams.get("nonce") ?? "");
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        return new Response(null, { status: 302, headers: { location: back.href } });
      }
      if (url.pathname === "/token") {
        const form = await request.formData();
        const nonce = nonces.get(String(form.get("code")));
        if (nonce === undefined) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const idToken = await new SignJWT({ ...claims, nonce })
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer(base)
          .setAudience(CLIENT)
          .setSubject(who.sub)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return Response.json({ access_token: `at-${who.sub}`, id_token: idToken, token_type: "Bearer", expires_in: 300 });
      }
      if (url.pathname === "/userinfo") return Response.json(claims);
      if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
      return new Response("not found", { status: 404 });
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, asked, stop: () => void server.stop(true) };
}

/// A browser sign-in with Google as the hint and `extra` added to the query.
/// Follows every hop until the client gets its code or a page stops it.
async function signIn(kcBase: string, realm: string, extra = ""): Promise<{ code: boolean; pages: string[] }> {
  const jar = new Map<string, string>();
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const back = `${kcBase}/realms/${realm}/account/`;
  let url =
    `${kcBase}/realms/${realm}/protocol/openid-connect/auth?client_id=account-console&response_type=code&scope=openid` +
    `&kc_idp_hint=google&redirect_uri=${encodeURIComponent(back)}&state=s&nonce=n` +
    `&code_challenge=${challenge}&code_challenge_method=S256${extra}`;
  const hops: string[] = [];
  for (let step = 0; step < 20; step += 1) {
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await fetch(url, { redirect: "manual", headers: cookie === "" ? {} : { cookie } });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    hops.push(`${response.status} ${url.split("?")[0] ?? url}`);
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      await response.body?.cancel();
      url = new URL(location, url).href;
      if (url.startsWith(back)) return { code: new URL(url).searchParams.has("code"), pages: [] };
      continue;
    }
    const body = await response.text();
    const feedback = /kc-feedback-text[^>]*>([^<]*)/.exec(body)?.[1]?.trim() ?? "";
    return { code: false, pages: [`${response.status} ${/<title>([^<]*)/.exec(body)?.[1] ?? ""} ${feedback} after ${hops.join(" | ")}`] };
  }
  return { code: false, pages: [`no end after ${hops.join(" | ")}`] };
}

interface Locked {
  state: AppState;
  kc: Keycloak;
  kcBase: string;
  realm: string;
  provider: Provider;
}

/// Runs `body` in a realm of its own with the fake Google as `google` and the lock on, then deletes the realm.
/// With `served`, the server's public address is Keycloak's own origin, so a browser can finish at the server.
async function withLock(name: string, who: Person, body: (locked: Locked) => Promise<void>, served = false): Promise<void> {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const realm = `dev-refusal-${name}-${process.pid}`;
  const state = await stateWith(cfg, db, [spec(), people()]);
  await settings.set(state.db().sql, REALM_SETTING, realm);
  const master = await Keycloak.master(state, realm);
  const kcBase = (cfg.keycloak.url ?? "").replace(/\/+$/, "");
  if (served) await settings.set(state.db().sql, PUBLIC_URL_SETTING, new URL(kcBase).origin);
  const provider = await fakeProvider(who);
  try {
    await bootstrap(state);
    const kc = await Keycloak.new(state);
    const idp = {
      alias: "google",
      providerId: "oidc",
      enabled: true,
      config: {
        authorizationUrl: `${provider.base}/auth`,
        tokenUrl: `${provider.base}/token`,
        userInfoUrl: `${provider.base}/userinfo`,
        jwksUrl: `${provider.base}/jwks`,
        issuer: provider.base,
        clientId: CLIENT,
        clientSecret: "fake-secret",
        clientAuthMethod: "client_secret_post",
        validateSignature: "true",
        useJwksUrl: "true",
        syncMode: "IMPORT",
        defaultScope: "openid email profile",
      },
    };
    await kc.send(kc.request("POST", kc.url(["identity-provider", "instances"])).json(idp), "identity provider");
    await applyLockToKeycloak(state, { enabled: true, domains: ["example.com"] });
    if (served) {
      await writeLock(state.db().sql, { enabled: true, domains: ["example.com"] });
      forgetLock();
    }
    await body({ state, kc, kcBase, realm, provider });
  } finally {
    provider.stop();
    await master.send(master.request("DELETE", master.url([])), "realm").catch(() => undefined);
  }
}

/// The number of Keycloak sessions `user` holds.
async function sessions(kc: Keycloak, user: string): Promise<number> {
  return (await kc.getJson(kc.url(["users", user, "sessions"]), "user", list)).length;
}

test("Keycloak passes prompt=select_account on to Google", async () => {
  await withLock("prompt", { sub: "g-prompt", email: "prompt@example.com", verified: true }, async ({ kcBase, realm, provider }) => {
    const done = await signIn(kcBase, realm, "&prompt=select_account");
    expect({ pages: done.pages, code: done.code }).toEqual({ pages: [], code: true });
    expect(provider.asked.map((query) => query.get("prompt"))).toEqual(["select_account"]);
  });
}, 120_000);

test("a refused account that Keycloak made during the sign-in is removed", async () => {
  await withLock("made", { sub: "g-wrong", email: "wrong@other.test", verified: true }, async ({ state, kc, kcBase, realm }) => {
    const startedMs = Date.now();
    const done = await signIn(kcBase, realm);
    expect({ pages: done.pages, code: done.code }).toEqual({ pages: [], code: true });
    const made = await kc.userByEmail("wrong@other.test");
    expect(made).toBeString();
    const id = made ?? "";
    expect(await kc.linkedProviders(id)).toEqual(["google"]);

    await undoRefusedSignIn(state, id, startedMs);
    expect(await kc.userByEmail("wrong@other.test")).toBeUndefined();
  });
}, 120_000);

test("a refused Google account linked to an existing person loses the link, the person stays", async () => {
  await withLock("linked", { sub: "g-known", email: "known@example.com", verified: false }, async ({ state, kc, kcBase, realm }) => {
    const id = await kc.createUser({
      email: "known@example.com",
      firstName: "Known",
      lastName: "Person",
      password: new Secret("Pw-123456789"),
      temporaryPassword: PasswordKind.Permanent,
      enabled: Enabled.Yes,
      attributes: {},
    });
    // The sign-in begins right after the person was made, so only the password tells them apart from a user Keycloak made.
    const startedMs = Date.now();
    const done = await signIn(kcBase, realm);
    expect({ pages: done.pages, code: done.code }).toEqual({ pages: [], code: true });
    expect(await kc.userByEmail("known@example.com")).toBe(id);
    expect(await kc.linkedProviders(id)).toEqual(["google"]);
    expect(await sessions(kc, id)).toBeGreaterThan(0);

    await undoRefusedSignIn(state, id, startedMs);
    expect(await kc.userByEmail("known@example.com")).toBe(id);
    expect((await kc.credentials(id)).map((one) => one.kind)).toEqual(["password"]);
    expect(await kc.linkedProviders(id)).toEqual([]);
    expect(await sessions(kc, id)).toBe(0);
  });
}, 120_000);

/// A browser sign-in that starts and ends at the server: Google start, every Keycloak hop, then the server's callback.
/// `jar` holds the browser's Keycloak cookies, so a second sign-in in the same browser can reuse them.
async function serverSignIn(state: AppState, jar = new Map<string, string>()): Promise<Response> {
  const routes = app(state);
  const start = await routes.request("/api/auth/google/start");
  let url = start.headers.get("location") ?? "";
  const pub = new URL(url).origin;
  for (let step = 0; step < 20; step += 1) {
    if (url.startsWith(`${pub}${CALLBACK_PATH}`)) {
      const at = new URL(url);
      return routes.request(`${at.pathname}${at.search}`);
    }
    const cookie = [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
    const response = await fetch(url, { redirect: "manual", headers: cookie === "" ? {} : { cookie } });
    for (const line of response.headers.getSetCookie()) {
      const [pair = ""] = line.split(";");
      const at = pair.indexOf("=");
      if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
    }
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (location === null) throw new Error(`Keycloak stopped at ${response.status} ${url}`);
    url = new URL(location, url).href;
  }
  throw new Error("the sign-in did not reach the server");
}

/// Runs a Google sign-in through the server for an existing person with a password, as `who` at Google.
/// Answers the server's answer, the person's id and their links to identity providers afterwards.
async function existingPersonSignsIn(name: string, who: Person): Promise<{ status: number; cookies: string[]; same: boolean; links: unknown[] } | undefined> {
  let seen: { status: number; cookies: string[]; same: boolean; links: unknown[] } | undefined;
  await withLock(
    name,
    who,
    async ({ state, kc }) => {
      const id = await kc.createUser({
        email: "known@example.com",
        firstName: "Known",
        lastName: "Person",
        password: new Secret("Pw-123456789"),
        temporaryPassword: PasswordKind.Permanent,
        enabled: Enabled.Yes,
        attributes: {},
      });
      const answer = await serverSignIn(state);
      seen = {
        status: answer.status,
        cookies: answer.headers.getSetCookie().map((cookie) => cookie.split("=", 1)[0] ?? ""),
        same: (await kc.userByEmail("known@example.com")) === id,
        links: await kc.linkedProviders(id),
      };
    },
    true,
  );
  return seen;
}

test("through the server, Google's unverified address cannot take an existing person's account: refused, not linked", async () => {
  const seen = await existingPersonSignsIn("unverified", { sub: "g-u", email: "known@example.com", verified: false, hd: "example.com" });
  if (seen === undefined) return;
  expect(seen).toEqual({ status: 403, cookies: [], same: true, links: [] });
}, 120_000);

test("through the server, a Google account of another Workspace cannot take it: refused, not linked", async () => {
  const seen = await existingPersonSignsIn("wronghd", { sub: "g-w", email: "known@example.com", verified: true, hd: "other.test" });
  if (seen === undefined) return;
  expect(seen).toEqual({ status: 403, cookies: [], same: true, links: [] });
}, 120_000);

test("through the server, a Google account outside any Workspace cannot take it: refused, not linked", async () => {
  const seen = await existingPersonSignsIn("nohd", { sub: "g-n", email: "known@example.com", verified: true });
  if (seen === undefined) return;
  expect(seen).toEqual({ status: 403, cookies: [], same: true, links: [] });
}, 120_000);

test("through the server, Google's verified address of the domain's Workspace gets in to the same account", async () => {
  const seen = await existingPersonSignsIn("verified", { sub: "g-v", email: "known@example.com", verified: true, hd: "example.com" });
  if (seen === undefined) return;
  expect(seen.status).toBe(303);
  expect(seen.cookies).toContain("omz_session");
  expect([seen.same, seen.links]).toEqual([true, ["google"]]);
}, 120_000);

test("after signing out, the next sign-in under the lock goes to Google again, not through Keycloak's session", async () => {
  await withLock(
    "again",
    { sub: "g-again", email: "again@example.com", verified: true, hd: "example.com" },
    async ({ state, provider }) => {
      const jar = new Map<string, string>();
      const first = await serverSignIn(state, jar);
      expect(first.status).toBe(303);
      const session = first.headers.getSetCookie().find((cookie) => cookie.startsWith("omz_session="))?.split(";")[0] ?? "";
      const out = await app(state).request("/api/auth/logout", { method: "POST", headers: { cookie: session } });
      expect(out.status).toBe(204);
      // Keycloak counts a session's age in whole seconds: max_age=0 asks again once a second has passed.
      await Bun.sleep(1100);
      // The browser still holds Keycloak's session cookies; Google is asked again all the same, with its chooser.
      const second = await serverSignIn(state, jar);
      expect(second.status).toBe(303);
      expect(provider.asked.map((query) => query.get("prompt"))).toEqual(["select_account", "select_account"]);
      // Keycloak keeps max_age to itself.
      expect(provider.asked.map((query) => query.get("max_age"))).toEqual([null, null]);
    },
    true,
  );
}, 120_000);
