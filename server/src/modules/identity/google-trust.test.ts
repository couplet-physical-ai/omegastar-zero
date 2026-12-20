// Runs against a real Keycloak when `OMZ_TEST_KEYCLOAK_URL`, `OMZ_TEST_KEYCLOAK_ADMIN_USER`,
// `OMZ_TEST_KEYCLOAK_ADMIN_PASSWORD` and `OMZ_TEST_DATABASE_URL` are set; skipped otherwise.
// Google is a small OpenID provider served by the test on 127.0.0.1, which the native Keycloak reaches.
//
// Without the lock, a Google account whose email matches an existing person must not take that account
// on Google's word alone. Keycloak's standard first-login flow asks for the person's password before it links them.
// (Under the lock, the silent first login links at once, and the server checks Google's own claims instead.)

import { expect, test } from "bun:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

import { Config, Secret, settings } from "../../core/index.ts";
import { bootstrap, reconcileGoogle } from "./bootstrap.ts";
import { spec } from "./index.ts";
import { Keycloak, REALM_SETTING } from "./kc.ts";
import { people, stateWith, TempDb } from "./testing.ts";

const REALM = `dev-google-trust-${process.pid}`;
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

/// A Google stand-in that signs in `email`, verified or not, and sends the browser straight back.
async function fakeProvider(email: string, verified: boolean): Promise<{ base: string; stop: () => void }> {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  const nonces = new Map<string, string>();
  const claims = { sub: "g-known", email, email_verified: verified, given_name: "Known", family_name: "Person" };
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
          .setSubject(claims.sub)
          .setIssuedAt()
          .setExpirationTime("5m")
          .sign(privateKey);
        return Response.json({ access_token: "at-known", id_token: idToken, token_type: "Bearer", expires_in: 300 });
      }
      if (url.pathname === "/userinfo") return Response.json(claims);
      if (url.pathname === "/jwks") return Response.json({ keys: [jwk] });
      return new Response("not found", { status: 404 });
    },
  });
  return { base: `http://127.0.0.1:${server.port}`, stop: () => void server.stop(true) };
}

/// A browser with a cookie jar that follows redirects until a page or the client's address.
class Browser {
  readonly #jar = new Map<string, string>();

  /// Follows `url` until a page answers (its HTML) or the browser reaches `back` (then `undefined`, with the code).
  async go(url: string, back: string, init: RequestInit = {}): Promise<{ page?: string; at: string; code: boolean }> {
    let next = url;
    let options = init;
    for (let step = 0; step < 20; step += 1) {
      const cookie = [...this.#jar].map(([name, value]) => `${name}=${value}`).join("; ");
      const headers = new Headers(options.headers);
      if (cookie !== "") headers.set("cookie", cookie);
      const response = await fetch(next, { ...options, headers, redirect: "manual" });
      for (const line of response.headers.getSetCookie()) {
        const [pair = ""] = line.split(";");
        const at = pair.indexOf("=");
        if (at > 0) this.#jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
      }
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await response.body?.cancel();
        next = new URL(location, next).href;
        options = {};
        if (next.startsWith(back)) return { at: next, code: new URL(next).searchParams.has("code") };
        continue;
      }
      return { page: await response.text(), at: next, code: false };
    }
    return { at: next, code: false };
  }
}

/// A PKCE challenge, as the account console's client requires.
async function challenge(): Promise<string> {
  const verifier = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
  return Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
}

/// The action of the page's first form, with HTML entities in it decoded.
function formAction(page: string): string {
  const action = /<form[^>]*action="([^"]*)"/.exec(page)?.[1] ?? "";
  return action.replaceAll("&amp;", "&");
}

test("without the lock, a Google account cannot take an existing person's account without that person's password", async () => {
  const cfg = config();
  if (cfg === undefined) {
    process.stderr.write("skipped: OMZ_TEST_KEYCLOAK_URL and admin credentials are not set\n");
    return;
  }
  await using db = await TempDb.create();
  if (db === null) return;
  const state = await stateWith(cfg, db, [spec(), people()]);
  await settings.set(state.db().sql, REALM_SETTING, REALM);
  const master = await Keycloak.master(state, REALM);
  const kcBase = (cfg.keycloak.url ?? "").replace(/\/+$/, "");
  // Google says the email is not verified: whoever holds this Google account may not own the address.
  const provider = await fakeProvider("known@example.com", false);
  try {
    await bootstrap(state);
    const kc = await Keycloak.new(state);
    // Google sign-in as setup makes it: Keycloak trusting Google's email, its standard first-login flow.
    const idp = {
      alias: "google",
      providerId: "oidc",
      enabled: true,
      trustEmail: true,
      firstBrokerLoginFlowAlias: "first broker login",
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
    const known = {
      username: "known@example.com",
      email: "known@example.com",
      emailVerified: true,
      enabled: true,
      firstName: "Known",
      lastName: "Person",
      credentials: [{ type: "password", value: "Pw-123456789", temporary: false }],
    };
    await kc.send(kc.request("POST", kc.url(["users"])).json(known), "user");
    const found = list(
      await (await kc.send(kc.request("GET", kc.url(["users"])).query([["email", "known@example.com"], ["exact", "true"]]), "user")).json(),
    );
    const id = String(found[0]?.["id"]);

    // Without the lock nothing of the lock's is applied.
    await reconcileGoogle(state);
    const rep = await kc.getJson(kc.url(["identity-provider", "instances", "google"]), "identity provider", record);
    expect([rep["trustEmail"], rep["firstBrokerLoginFlowAlias"]]).toEqual([true, "first broker login"]);

    // A Google sign-in with the same email: Keycloak asks to link, and linking asks for the person's password.
    const back = `${kcBase}/realms/${REALM}/account/`;
    const browser = new Browser();
    const start =
      `${kcBase}/realms/${REALM}/protocol/openid-connect/auth?client_id=account-console&response_type=code&scope=openid` +
      `&kc_idp_hint=google&redirect_uri=${encodeURIComponent(back)}&state=s&nonce=n` +
      `&code_challenge=${await challenge()}&code_challenge_method=S256`;
    const confirm = await browser.go(start, back);
    expect(confirm.code).toBe(false);
    expect(confirm.page ?? "").toContain("linkAccount");
    const linked = await browser.go(formAction(confirm.page ?? ""), back, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "submitAction=linkAccount",
    });
    expect(linked.code).toBe(false);
    expect(linked.page ?? "").toContain('name="password"');
    const links = list(await kc.getJson(kc.url(["users", id, "federated-identity"]), "user"));
    expect(links).toEqual([]);
  } finally {
    provider.stop();
    await master.send(master.request("DELETE", master.url([])), "realm").catch(() => undefined);
  }
}, 120_000);
