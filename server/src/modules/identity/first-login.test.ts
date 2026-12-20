// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set; skipped otherwise.
// Google is a small OpenID provider served by the test on 127.0.0.1, which the native Keycloak reaches.

import { expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { Config, Secret, settings } from "../../core/index.ts";
import { bootstrap } from "./bootstrap.ts";
import { FIRST_LOGIN_FLOW } from "./first_login.ts";
import { spec } from "./index.ts";
import { Keycloak, REALM_SETTING } from "./kc.ts";
import { applyLockToKeycloak } from "./lock-kc.ts";
import { people, stateWith, TempDb } from "./testing.ts";

const REALM = `dev-first-login-${process.pid}`;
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

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function list(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

interface Person {
  sub: string;
  email: string;
  given: string;
  family: string;
}

/// A Google stand-in: sends the browser straight back with a code naming `person()`, and answers tokens for it.
async function fakeProvider(person: () => Person): Promise<{ base: string; stop: () => void }> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map<string, { who: Person; nonce: string }>();
  const claims = (who: Person): Record<string, unknown> => ({
    sub: who.sub,
    email: who.email,
    email_verified: true,
    name: `${who.given} ${who.family}`,
    given_name: who.given,
    family_name: who.family,
  });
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
        const code = crypto.randomUUID();
        codes.set(code, { who: person(), nonce: url.searchParams.get("nonce") ?? "" });
        const back = new URL(url.searchParams.get("redirect_uri") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        return new Response(null, { status: 302, headers: { location: back.href } });
      }
      if (url.pathname === "/token") {
        const form = await request.formData();
        const issued = codes.get(String(form.get("code")));
        if (issued === undefined) return Response.json({ error: "invalid_grant" }, { status: 400 });
        const idToken = await new SignJWT({ ...claims(issued.who), nonce: issued.nonce })
          .setProtectedHeader({ alg: "RS256", kid: "k1" })
          .setIssuer(base)
          .setAudience(CLIENT)
          .setSubject(issued.who.sub)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return Response.json({ access_token: `at-${issued.who.sub}`, id_token: idToken, token_type: "Bearer", expires_in: 300 });
      }
      if (url.pathname === "/userinfo") {
        const token = (request.headers.get("authorization") ?? "").replace(/^Bearer at-/, "");
        const who = [...codes.values()].find((one) => one.who.sub === token)?.who ?? person();
        return Response.json(claims(who));
      }
      if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
      return new Response("not found", { status: 404 });
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

/// A browser sign-in with Google as the hint: every hop until the client gets its code or a page stops it.
async function signIn(
  kcBase: string,
  realm: string,
  client = "account-console",
): Promise<{ hops: string[]; code: boolean; pages: string[]; token?: string }> {
  const jar = new Map<string, string>();
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
  const back = `${kcBase}/realms/${realm}/account/`;
  let url =
    `${kcBase}/realms/${realm}/protocol/openid-connect/auth?client_id=${client}&response_type=code&scope=openid` +
    `&kc_idp_hint=google&redirect_uri=${encodeURIComponent(back)}&state=s&nonce=n` +
    `&code_challenge=${challenge}&code_challenge_method=S256`;
  const hops: string[] = [];
  const pages: string[] = [];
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
      if (url.startsWith(back)) {
        const code = new URL(url).searchParams.get("code");
        if (code === null) return { hops, code: false, pages };
        const form = new URLSearchParams({ grant_type: "authorization_code", client_id: client, code, redirect_uri: back, code_verifier: verifier });
        const tokens = await fetch(`${kcBase}/realms/${realm}/protocol/openid-connect/token`, { method: "POST", body: form });
        const token = ((await tokens.json()) as { access_token?: string }).access_token;
        return { hops, code: true, pages, ...(token === undefined ? {} : { token }) };
      }
      continue;
    }
    const body = await response.text();
    const feedback = /kc-feedback-text[^>]*>([^<]*)/.exec(body)?.[1]?.trim() ?? "";
    pages.push(`${response.status} ${/<title>([^<]*)/.exec(body)?.[1] ?? ""} ${feedback} after ${hops.join(" | ")}`);
    return { hops, code: false, pages };
  }
  return { hops, code: false, pages };
}

test("under the lock a first Google sign-in shows no Keycloak page: a new person gets one account, a known email is linked to its own, and off gives back Google's first-login flow", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  const sql = state.db().sql;
  await settings.set(sql, REALM_SETTING, REALM);
  const master = await Keycloak.master(state, REALM);
  const kcBase = (cfg.keycloak.url ?? "").replace(/\/+$/, "");
  let who: Person = { sub: "g-new", email: "new@example.com", given: "New", family: "Person" };
  const provider = await fakeProvider(() => who);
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
    const google = async (): Promise<[unknown, unknown]> => {
      const rep = await kc.getJson(kc.url(["identity-provider", "instances", "google"]), "identity provider", record);
      return [rep["firstBrokerLoginFlowAlias"], rep["trustEmail"] === true];
    };
    const before = await google();
    const actionsBefore = (await kc.getJson(kc.url(["authentication", "required-actions"]), "required action", list))
      .filter((one) => one["enabled"] === true)
      .map((one) => String(one["alias"]))
      .toSorted();
    expect(actionsBefore).toContain("UPDATE_PASSWORD");
    const byEmail = async (email: string): Promise<Record<string, unknown>[]> => {
      const request = kc.request("GET", kc.url(["users"])).query([
        ["email", email],
        ["exact", "true"],
      ]);
      return list(await (await kc.send(request, "user")).json());
    };
    const links = async (id: string): Promise<unknown[]> =>
      (await kc.getJson(kc.url(["users", id, "federated-identity"]), "user", list)).map((one) => one["identityProvider"]);

    await applyLockToKeycloak(state, { enabled: true, domains: ["example.com"] });
    expect(await google()).toEqual([FIRST_LOGIN_FLOW, true]);
    // A step an earlier version put in the linking subflow is removed when the lock is applied again.
    const linking = "google-only existing account";
    const extra = kc.url(["authentication", "flows", linking, "executions", "execution"]);
    await kc.send(kc.request("POST", extra).json({ provider: "idp-detect-existing-broker-user" }), "authentication flow");
    await applyLockToKeycloak(state, { enabled: true, domains: ["example.com"] });
    const held = await kc.getJson(kc.url(["authentication", "flows", linking, "executions"]), "authentication flow", list);
    expect(held.map((one) => one["providerId"])).toEqual(["idp-auto-link"]);

    // (a) A new person: no page, one account, linked to Google.
    const first = await signIn(kcBase, REALM);
    expect({ pages: first.pages, code: first.code }).toEqual({ pages: [], code: true });
    const made = await byEmail("new@example.com");
    expect(made.length).toBe(1);
    expect(await links(String(made[0]?.["id"]))).toEqual(["google"]);

    // (b) A known email with a password: no page, still that one account, now linked to Google.
    const known = {
      username: "old@example.com",
      email: "old@example.com",
      emailVerified: true,
      enabled: true,
      firstName: "Old",
      lastName: "Person",
      credentials: [{ type: "password", value: "Pw-123456789", temporary: false }],
    };
    await kc.send(kc.request("POST", kc.url(["users"])).json(known), "user");
    const [old] = await byEmail("old@example.com");
    const oldId = String(old?.["id"]);
    who = { sub: "g-old", email: "old@example.com", given: "Old", family: "Person" };
    const second = await signIn(kcBase, REALM);
    expect({ pages: second.pages, code: second.code }).toEqual({ pages: [], code: true });
    const after = await byEmail("old@example.com");
    expect(after.map((one) => one["id"])).toEqual([oldId]);
    expect(await links(oldId)).toEqual(["google"]);

    // (d) A known email with a temporary password from an admin reset: no page to change it, signed in.
    const actions = async (): Promise<string[]> =>
      (await kc.getJson(kc.url(["authentication", "required-actions"]), "required action", list))
        .filter((one) => one["enabled"] === true)
        .map((one) => String(one["alias"]))
        .toSorted();
    const temporary = { ...known, username: "temp@example.com", email: "temp@example.com", firstName: "Temp" };
    temporary.credentials = [{ type: "password", value: "Pw-123456789", temporary: true }];
    await kc.send(kc.request("POST", kc.url(["users"])).json(temporary), "user");
    who = { sub: "g-temp", email: "temp@example.com", given: "Temp", family: "Person" };
    const third = await signIn(kcBase, REALM);
    expect({ pages: third.pages, code: third.code }).toEqual({ pages: [], code: true });
    expect(await actions()).toEqual([]);

    // (e) Every account may read Google's own token of its sign-in, which holds Google's claims.
    // A client that carries the account's roles stands in for the server's.
    const back = `${kcBase}/realms/${REALM}/account/*`;
    const app = { clientId: "lock-test", publicClient: true, standardFlowEnabled: true, fullScopeAllowed: true, redirectUris: [back] };
    await kc.send(kc.request("POST", kc.url(["clients"])).json(app), "client");
    who = { sub: "g-new", email: "new@example.com", given: "New", family: "Person" };
    const fourth = await signIn(kcBase, REALM, "lock-test");
    expect({ pages: fourth.pages, token: typeof fourth.token }).toEqual({ pages: [], token: "string" });
    const stored = await fetch(`${kcBase}/realms/${REALM}/broker/google/token`, {
      headers: { authorization: `Bearer ${fourth.token ?? ""}` },
    });
    // Keycloak answers the provider's token response as it was stored: JSON for an OpenID provider.
    const kept = stored.status === 200 ? record(await stored.json()) : {};
    expect([stored.status, typeof kept["id_token"]]).toEqual([200, "string"]);

    // (c) Off: Google's first-login flow, email trust, the realm's required actions and Google's tokens as they were.
    await applyLockToKeycloak(state, { enabled: false, domains: [] });
    expect(await google()).toEqual(before);
    expect(await actions()).toEqual(actionsBefore);
    const googleAfter = await kc.getJson(kc.url(["identity-provider", "instances", "google"]), "identity provider", record);
    expect(googleAfter["storeToken"] === true).toBe(false);
    const offRead = await fetch(`${kcBase}/realms/${REALM}/broker/google/token`, {
      headers: { authorization: `Bearer ${(await signIn(kcBase, REALM, "lock-test")).token ?? ""}` },
    });
    expect(offRead.status).not.toBe(200);
  } finally {
    provider.stop();
    await master.send(master.request("DELETE", master.url([])), "realm").catch(() => undefined);
  }
}, 120_000);
