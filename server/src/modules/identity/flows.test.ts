import { describe, expect, test } from "bun:test";

import { Actor, Config, newId, settings } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { PASSKEY_SETTING } from "./bootstrap.ts";
import {
  type Outcome,
  appPath,
  authUrl,
  loginErrorTarget,
  Method,
  page,
  registrationResult,
  registrationWords,
  requestOrigin,
  withQuery,
} from "./flows.ts";
import { createSession, spec } from "./index.ts";
import { SECRET_SETTING } from "./kc.ts";
import type { LoginState } from "./store.ts";
import { app, at, call, queryValue, state as stateFor, TempDb, type Value } from "./testing.ts";
import { pkceChallenge } from "./token.ts";

function signedIn(user: string, action: string | undefined): Outcome {
  return { kind: "SignedIn", user, action };
}

describe("flows", () => {
  test("registration_pages_say_what_happened", () => {
    const titles = ["added", "cancelled", "wrong_account", "error", "other"].map(
      (result) => registrationWords(result)[0],
    );
    expect(titles).toEqual([
      "Passkey added",
      "No passkey was added",
      "Signed in as someone else",
      "The passkey was not added",
      "The passkey was not added",
    ]);
  });

  test("failed_browser_sign_ins_return_to_the_app", () => {
    expect(loginErrorTarget("access_denied")).toBe("/?login_error=access_denied");
    expect(loginErrorTarget("a&b=<c>")).toBe("/?login_error=abc");
    expect(loginErrorTarget(undefined)).toBe("/?login_error=missing_code");
  });

  test("sign_ins_go_through_keycloak_with_pkce", () => {
    const login: LoginState = {
      verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      redirectUri: "https://work.example.com/api/auth/callback",
      flow: { kind: "Login", returnTo: undefined },
    };
    const url = authUrl("https://work.example.com", "omz", "st", login, [["kc_idp_hint", "google"]]);
    expect(url).toBe(
      "https://work.example.com/kc/realms/omz/protocol/openid-connect/auth?client_id=omz-server" +
        "&response_type=code&scope=openid" +
        "&redirect_uri=https%3A%2F%2Fwork.example.com%2Fapi%2Fauth%2Fcallback&state=st" +
        "&code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM&code_challenge_method=S256" +
        "&kc_idp_hint=google",
    );
    const plain = authUrl("https://w.example.com", "omz", "s", login, []);
    expect(plain.endsWith("code_challenge_method=S256")).toBe(true);
    expect(() => authUrl("not a url", "omz", "s", login, [])).toThrow();
  });

  test("return_paths_stay_in_the_app", () => {
    for (const good of ["/", "/settings/security", "/x?tab=1&y=2"]) {
      expect(appPath(good)).toBe(good);
    }
    expect(appPath("  /a ")).toBe("/a");
    for (const bad of ["", "x", "//evil.example.com", "https://evil.example.com", "/\\evil.example.com", "/a\nb"]) {
      expect(() => appPath(bad), JSON.stringify(bad)).toThrow();
    }
  });

  test("registrations_report_how_they_ended", () => {
    const person = newId();
    const cases: [Outcome, string][] = [
      [signedIn(person, "success"), "added"],
      [signedIn(person, "cancelled"), "cancelled"],
      [signedIn(person, "error"), "error"],
      [signedIn(person, undefined), "error"],
      [signedIn(newId(), "success"), "wrong_account"],
      [{ kind: "Failed", error: "access_denied" }, "error"],
    ];
    for (const [outcome, want] of cases) {
      expect(registrationResult(person, outcome), JSON.stringify(outcome)).toBe(want);
    }
  });

  test("queries_are_appended", () => {
    expect(withQuery("/s", "passkey", "added")).toBe("/s?passkey=added");
    expect(withQuery("/s?a=1", "passkey", "added")).toBe("/s?a=1&passkey=added");
  });

  test("handoffs_pick_the_identity_provider", () => {
    expect(Method.extra("google")).toEqual([["kc_idp_hint", "google"]]);
    expect(Method.extra("passkey")).toEqual([["prompt", "login"]]);
    expect(Method.asStr(Method.Google)).toBe("google");
    expect(Method.asStr(Method.Passkey)).toBe("passkey");
  });

  test("the_origin_comes_from_the_forwarded_host_first", () => {
    const headers = new Headers();
    expect(requestOrigin(headers)).toBeUndefined();
    headers.set("host", "203.0.113.7:7443");
    expect(requestOrigin(headers)).toBe("https://203.0.113.7:7443");
    headers.set("x-forwarded-host", "work.example.com");
    expect(requestOrigin(headers)).toBe("https://work.example.com");
  });
});

// ---- handler parity: extractors, statuses, headers and bodies as axum answered them ----

/// One base64url JWT segment of `value`.
function part(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

/// An unsigned token whose claims name `sub`, as Keycloak's token endpoint answers it.
function jwt(sub: string): string {
  return `${part({ alg: "none" })}.${part({ sub })}.sig`;
}

interface FakeKeycloak {
  url: string;
  /// Every form posted to the token endpoint, in order.
  forms: [string, string][][];
  stop(): void;
}

/// The fake Keycloak maps each user id to its email address.
/// Authorization code `code:<id>` signs in that user, and all users receive `roles`.
function fakeKeycloak(users: Map<string, string>, roles: string[]): FakeKeycloak {
  const forms: [string, string][][] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (request.method === "POST" && path === "/kc/realms/omz/protocol/openid-connect/token") {
        const form = [...new URLSearchParams(await request.text())];
        forms.push(form);
        const get = (key: string) => form.find(([name]) => name === key)?.[1];
        if (get("grant_type") === "client_credentials") return Response.json({ access_token: "admin", expires_in: 300 });
        const code = get("code") ?? "";
        if (get("grant_type") === "authorization_code" && code.startsWith("code:")) {
          return Response.json({ access_token: jwt(code.slice(5)), token_type: "Bearer" });
        }
        return Response.json({ error: "invalid_grant", error_description: "Code not valid" }, { status: 400 });
      }
      const user = /^\/kc\/admin\/realms\/omz\/users\/([^/]+)(\/role-mappings\/realm\/composite)?$/.exec(path);
      const email = user === null ? undefined : users.get(user[1] ?? "");
      if (request.method === "GET" && user !== null && email !== undefined) {
        if (user[2] !== undefined) return Response.json(roles.map((name) => ({ name })));
        return Response.json({ id: user[1], email, firstName: "Ada", lastName: "Lovelace", enabled: true, attributes: {} });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, forms, stop: () => server.stop(true) };
}

function configFor(keycloak: FakeKeycloak): Config {
  const config = Config.default();
  config.domain = "work.example.com";
  config.keycloak = { url: `${keycloak.url}/kc` };
  return config;
}

const CHRONO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const SESSION_COOKIE = /^omz_session=(omz_s_[A-Za-z0-9_-]{43}); Path=\/; Max-Age=2592000; HttpOnly; Secure; SameSite=Lax$/;

/// The page of flows.rs `page`, written out from its Rust format string.
function rustPage(title: string, text: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<title>${title}</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:0;` +
    "display:grid;place-items:center;min-height:100vh;background:#f6f6f4;color:#1c1c1c}" +
    "main{max-width:28rem;padding:2rem}h1{font-size:1.4rem;margin:0 0 .5rem}" +
    "@media (prefers-color-scheme:dark){body{background:#151515;color:#ececec}}</style></head>" +
    `<body><main><h1>${title}</h1><p>${text}</p></main></body></html>`
  );
}

async function raw(
  routes: ReturnType<typeof app>,
  method: string,
  uri: string,
  headers: [string, string][] = [],
  body?: string,
): Promise<Response> {
  return routes.request(uri, { method, headers, body });
}

describe("flows handlers", () => {
  test("query_fields_given_twice_are_rejected_as_serde_did", async () => {
    // serde_urlencoded hands every pair to the derived struct visitor: a field twice is `duplicate field`.
    const st = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const routes = moduleApp(st);
    const cases: [string, string][] = [
      ["/api/auth/passkey/start?return=%2Fa&return=%2Fb", "return"],
      ["/api/auth/google/start?return=/a&x=1&return=/b", "return"],
      ["/api/auth/callback?state=a&code=c&state=b", "state"],
      ["/api/auth/callback?code=a&error=x&code=b", "code"],
      ["/api/auth/callback?error=a&%65rror=b", "error"],
      ["/api/auth/callback?kc_action_status=a&kc_action_status=b&state=s", "kc_action_status"],
    ];
    for (const [uri, field] of cases) {
      const response = await routes.request(uri);
      const body = (await response.json()) as Value;
      expect([response.status, at(body, "error", "code")], `${uri} (${field} twice)`).toEqual([400, "bad_request"]);
    }
    // Keys that are no field are ignored, repeated or not.
    const ignored = await routes.request("/api/auth/callback?x=1&x=2&error=access_denied");
    expect([ignored.status, ignored.headers.get("location")]).toEqual([303, "/?login_error=access_denied"]);
    const start = await routes.request("/api/auth/passkey/start?x=1&x=2");
    expect(start.status).toBe(503);
  });

  test("handoff_methods_are_read_as_serde_json_did", async () => {
    const st = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const routes = moduleApp(st);
    // The server rejects these bodies with the listed status codes.
    // serde_json syntax errors return 400; data errors return 422.
    const cases: [string, number][] = [
      ['{"method": 5}', 400],
      ['{"method": 1.0}', 400],
      ['{"method": null}', 400],
      ['{"method": true}', 400],
      ['{"method": ["passkey"]}', 400],
      ['{"method": {}}', 400],
      ['{"method": {"passkey": null, "google": null}}', 400],
      ['{"method": {"passkey": 1}}', 422],
      ['{"method": {"passkey": -2}}', 422],
      ['{"method": {"passkey": 1.0}}', 422],
      ['{"method": {"passkey": 1.5}}', 422],
      ['{"method": {"passkey": 1e21}}', 422],
      ['{"method": {"google": "x"}}', 422],
      ['{"method": {"google": [1]}}', 422],
      ['{"method": {"nope": null}}', 422],
      ['{"method": "nope"}', 422],
      ["{}", 422],
    ];
    for (const [body, status] of cases) {
      const response = await routes.request("/api/auth/handoff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const answer = (await response.json()) as Value;
      expect([response.status, at(answer, "error", "code")], body).toEqual([
        status,
        status === 422 ? "invalid_body" : "bad_request",
      ]);
    }
    // Both forms of a known method get past the extractor; the database is next.
    for (const body of ['{"method": "passkey"}', '{"method": {"google": null}, "x": 1}']) {
      const response = await routes.request("/api/auth/handoff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(response.status, body).toBe(503);
    }
  });

  test("passkey_sign_ins_and_registrations_finish_through_the_callback", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const person = newId();
    const other = newId();
    const keycloak = fakeKeycloak(
      new Map([
        [person, "ada@example.com"],
        [other, "bob@example.com"],
      ]),
      ["member"],
    );
    try {
      const st = await stateFor(configFor(keycloak), db);
      await settings.set(st.db().sql, PASSKEY_SETTING, "work.example.com");
      await settings.set(st.db().sql, SECRET_SETTING, "s3cret");
      const routes = app(st);

      // Sign-in: 303 to Keycloak with PKCE, no body and no content type.
      let response = await raw(routes, "GET", "/api/auth/passkey/start?return=%2Fdocs%3Fx%3D1");
      let location = response.headers.get("location") ?? "";
      expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([303, null, ""]);
      const prefix =
        "https://work.example.com/kc/realms/omz/protocol/openid-connect/auth?client_id=omz-server" +
        "&response_type=code&scope=openid&redirect_uri=https%3A%2F%2Fwork.example.com%2Fapi%2Fauth%2Fcallback&state=";
      expect(location.startsWith(prefix)).toBe(true);
      expect(location.endsWith("&code_challenge_method=S256&prompt=login")).toBe(true);
      let loginState = queryValue(location, "state") ?? "";
      const challenge = queryValue(location, "code_challenge");
      response = await raw(routes, "GET", `/api/auth/callback?code=code:${person}&state=${loginState}`);
      expect([response.status, response.headers.get("location"), response.headers.get("content-type")]).toEqual([
        303,
        "/docs?x=1",
        null,
      ]);
      expect(response.headers.get("set-cookie") ?? "").toMatch(SESSION_COOKIE);
      const exchange = keycloak.forms.at(-1) ?? [];
      const verifier = exchange.find(([name]) => name === "code_verifier")?.[1] ?? "";
      expect(exchange).toEqual([
        ["client_id", "omz-server"],
        ["client_secret", "s3cret"],
        ["grant_type", "authorization_code"],
        ["code", `code:${person}`],
        ["redirect_uri", "https://work.example.com/api/auth/callback"],
        ["code_verifier", verifier],
      ]);
      expect(pkceChallenge(verifier)).toBe(challenge as string);
      let [status, , body] = await call(routes, "GET", `/api/auth/callback?code=code:${person}&state=${loginState}`, []);
      expect([status, at(body, "error", "code")]).toEqual([400, "invalid_login_state"]);

      // A cancelled ceremony lands on the app, told why, without a session.
      response = await raw(routes, "GET", "/api/auth/passkey/start");
      loginState = queryValue(response.headers.get("location") ?? "", "state") ?? "";
      response = await raw(routes, "GET", `/api/auth/callback?error=access_denied&state=${loginState}`);
      expect([response.status, response.headers.get("location"), response.headers.get("set-cookie")]).toEqual([
        303,
        "/?login_error=access_denied",
        null,
      ]);

      // The Json extractor answers before the handler finds nobody signed in.
      response = await raw(routes, "POST", "/api/me/passkeys/register", [], "{}");
      expect(response.status).toBe(415);
      [status] = await call(routes, "POST", "/api/me/passkeys/register", [], {});
      expect(status).toBe(401);

      // Registration: a Keycloak URL with the action, then back to the app or a page.
      const auth: [string, string][] = [["authorization", `Bearer ${await createSession(st, person)}`]];
      response = await raw(
        routes,
        "POST",
        "/api/me/passkeys/register",
        [...auth, ["content-type", "application/json"]],
        '{"return": "/settings/security"}',
      );
      expect([response.status, response.headers.get("content-type")]).toEqual([200, "application/json"]);
      body = (await response.json()) as Value;
      expect(Object.keys(body)).toEqual(["url"]);
      location = body.url as string;
      expect(location.endsWith("&kc_action=webauthn-register-passwordless&login_hint=ada%40example.com")).toBe(true);
      loginState = queryValue(location, "state") ?? "";
      response = await raw(
        routes,
        "GET",
        `/api/auth/callback?code=code:${person}&state=${loginState}&kc_action_status=success`,
      );
      expect([response.status, response.headers.get("location"), response.headers.get("set-cookie")]).toEqual([
        303,
        "/settings/security?passkey=added",
        null,
      ]);
      [, , body] = await call(routes, "POST", "/api/me/passkeys/register", auth, { return: null });
      loginState = queryValue(body.url as string, "state") ?? "";
      response = await raw(routes, "GET", `/api/auth/callback?code=code:${other}&state=${loginState}&kc_action_status=success`);
      expect([response.status, response.headers.get("content-type"), response.headers.get("set-cookie")]).toEqual([
        200,
        "text/html; charset=utf-8",
        null,
      ]);
      expect(await response.text()).toBe(
        rustPage(
          "Signed in as someone else",
          "The passkey went to the account signed in on this browser. Sign out of it and try again.",
        ),
      );
      await st.db().close();
    } finally {
      keycloak.stop();
    }
  });

  test("a_handoff_is_created_opened_finished_and_claimed_once", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const person = newId();
    const keycloak = fakeKeycloak(new Map([[person, "ada@example.com"]]), ["member"]);
    try {
      const st = await stateFor(configFor(keycloak), db);
      await settings.set(st.db().sql, PASSKEY_SETTING, "work.example.com");
      await settings.set(st.db().sql, SECRET_SETTING, "s3cret");
      const routes = app(st);
      const json: [string, string][] = [["content-type", "application/json"]];

      let response = await raw(routes, "POST", "/api/auth/handoff", json, '{"method": "passkey"}');
      expect([response.status, response.headers.get("content-type")]).toEqual([201, "application/json"]);
      const handoff = (await response.json()) as Value;
      expect(Object.keys(handoff)).toEqual(["id", "url", "poll_token", "expires_at"]);
      expect(handoff.url).toBe(`https://work.example.com/api/auth/handoff/${handoff.id}/open`);
      expect(handoff.expires_at).toMatch(CHRONO);
      const claimUri = `/api/auth/handoff/${handoff.id}/claim`;
      const claim = JSON.stringify({ poll_token: handoff.poll_token });

      let [status, , body] = await call(routes, "POST", claimUri, [], { poll_token: "wrong" });
      expect([status, at(body, "error", "code")]).toEqual([404, "not_found"]);
      response = await raw(routes, "POST", claimUri, json, claim);
      expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([
        202,
        "application/json",
        '{"status":"pending"}',
      ]);
      // Path is extracted before Json, so a bad id answers (400) before a bad body (422).
      response = await raw(routes, "POST", "/api/auth/handoff/nope/claim", json, "{}");
      expect([response.status, at(await response.json(), "error", "code")]).toEqual([400, "bad_request"]);
      response = await raw(routes, "POST", `/api/auth/handoff/${handoff.id}/claim`, json, "{}");
      expect([response.status, at(await response.json(), "error", "code")]).toEqual([422, "invalid_body"]);

      response = await raw(routes, "GET", `/api/auth/handoff/${handoff.id}/open`);
      const location = response.headers.get("location") ?? "";
      expect([response.status, location.endsWith("&prompt=login")]).toEqual([303, true]);
      const loginState = queryValue(location, "state") ?? "";
      response = await raw(routes, "GET", `/api/auth/callback?code=code:${person}&state=${loginState}`);
      expect([response.status, response.headers.get("content-type"), response.headers.get("set-cookie")]).toEqual([
        200,
        "text/html; charset=utf-8",
        null,
      ]);
      expect(await response.text()).toBe(
        rustPage("You are signed in", "Return to the app; it continues on its own. You can close this tab."),
      );
      response = await raw(routes, "GET", `/api/auth/handoff/${handoff.id}/open`);
      expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([
        410,
        "text/html; charset=utf-8",
        rustPage("This sign-in link expired", "Start signing in again in the app."),
      ]);

      response = await raw(routes, "POST", claimUri, json, claim);
      expect([response.status, response.headers.get("content-type")]).toEqual([200, "application/json"]);
      const answer = (await response.json()) as Value;
      expect(Object.keys(answer)).toEqual(["session", "user"]);
      expect(answer.user).toEqual({
        id: person,
        email: "ada@example.com",
        name: "Ada Lovelace",
        roles: ["member"],
        permissions: answer.user.permissions,
        photo_url: null,
      });
      expect(Object.keys(answer.user)).toEqual(["id", "email", "name", "roles", "permissions", "photo_url"]);
      const cookie = SESSION_COOKIE.exec(response.headers.get("set-cookie") ?? "");
      expect(cookie?.[1]).toBe(answer.session);
      [status] = await call(routes, "POST", claimUri, [], { poll_token: handoff.poll_token });
      expect(status).toBe(404);

      // A sign-in that did not finish says so, and Google handoffs go straight to Google.
      await settings.set(st.db().sql, "access.google", true);
      [status, , body] = await call(routes, "POST", "/api/auth/handoff", [], { method: { google: null } });
      expect(status).toBe(201);
      response = await raw(routes, "GET", `/api/auth/handoff/${body.id}/open`);
      const google = response.headers.get("location") ?? "";
      expect([google.endsWith("&kc_idp_hint=google"), google.includes("prompt=")]).toEqual([true, false]);
      response = await raw(routes, "GET", `/api/auth/callback?error=access_denied&state=${queryValue(google, "state")}`);
      expect([response.status, await response.text()]).toEqual([
        200,
        rustPage("Sign-in did not finish", "Return to the app and try again."),
      ]);
      await st.db().close();
    } finally {
      keycloak.stop();
    }
  });

  test("pages_are_html_with_the_status_given", async () => {
    const response = page(410, "T", "x");
    expect([response.status, response.headers.get("content-type"), await response.text()]).toEqual([
      410,
      "text/html; charset=utf-8",
      rustPage("T", "x"),
    ]);
  });
});
