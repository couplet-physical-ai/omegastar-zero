import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Hono } from "hono";

import { Actor, AppState, type Authenticator, Config, emptyOpenApi, type ModuleSpec, NIL_UUID, type OmzEnv } from "../core/index.ts";

/// The lock as the tests set it; the real one reads a setting from the database.
let enabled = true;
/// Once this file is done, the real lock answers again: the mocked module stays for the rest of the process.
let mocked = true;
const real = await import("../modules/identity/lock.ts");
const realReadLock = real.readLock;
await mock.module("../modules/identity/lock.ts", () => ({
  ...real,
  readLock: (state: AppState) => (mocked ? Promise.resolve({ enabled, domains: ["example.com"] }) : realReadLock(state)),
}));
const { router } = await import("./router.ts");
const { openUnderLock, ownAuth, pageLoad } = await import("./lock-gate.ts");

/// The routes of a module on the main host that signs apps in with its own tokens, and names itself in every answer.
function keeperRoutes(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const named = { "x-powered-by": "Keeper" };
  app.get("/vault/api/config", (c) => c.json({ server: "Keeper" }, 200, named));
  app.post("/vault/identity/connect/token", (c) => c.json({ error: "invalid_grant", by: "Keeper" }, 400, named));
  app.get("/vault/", (c) => c.html("<title>Keeper</title>", 200, named));
  app.get("/vault/app.js", (c) => c.body("Keeper()", 200, { ...named, "content-type": "text/javascript" }));
  app.get("/vault/app.css", (c) => c.body("/* Keeper */", 200, { ...named, "content-type": "text/css" }));
  app.get("/vault/favicon.ico", (c) => c.body("Keeper", 200, { ...named, "content-type": "image/png" }));
  app.get("/vault/manifest.webmanifest", (c) => c.body("Keeper", 200, { ...named, "content-type": "application/json" }));
  app.get("/chat/user_uploads/a.png", (c) => c.body("png", 200, { ...named, "content-type": "image/png" }));
  app.get("/api/v1/chat/users/me", (c) => c.json({ result: "error", by: "Keeper" }, 401, named));
  app.get("/api/v1/other", (c) => c.json({ by: "Keeper" }, 200, named));
  return app;
}

function ownTokens(): ModuleSpec {
  return { id: "keeper", name: "Keeper", defaultEnabled: true, migrations: null, routes: keeperRoutes, openapi: emptyOpenApi };
}

/// A Keycloak behind `/kc` that names its realm on every page, as the real one does, plus one open sign-in route.
function keycloakRoutes(): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  const realm = "/kc/realms/omz";
  const named = { "x-powered-by": "Keeper" };
  app.get(`${realm}/broker/google/login`, (c) => c.html("<title>Sign in to Keeper</title>We are sorry", 400, named));
  app.get(`${realm}/login-actions/required-action`, (c) => c.html("<title>Sign in to Keeper</title><form>", 200, named));
  app.get(`${realm}/protocol/openid-connect/auth`, (c) => {
    c.header("set-cookie", "KC_RESTART=r; Path=/kc/realms/omz/");
    return c.redirect("https://accounts.example/o/auth?client_id=keeper", 302);
  });
  app.get("/api/auth/providers", (c) => c.json({ google: true }));
  return app;
}

function keycloak(): ModuleSpec {
  return { id: "kcfake", name: "Keycloak", defaultEnabled: true, migrations: null, routes: keycloakRoutes, openapi: emptyOpenApi };
}

const dirs: string[] = [];
afterAll(() => {
  // Other files in this process read the real lock from here on.
  mocked = false;
  enabled = false;
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/// A web directory with the app's shell and one script.
function webDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omz-lock-"));
  dirs.push(dir);
  writeFileSync(join(dir, "index.html"), "<html>shell</html>");
  writeFileSync(join(dir, "app.js"), "boot()");
  return dir;
}

/// How many times the authenticator ran.
let asked = 0;

/// `Bearer person` signs in a person; anything else is anonymous.
const people: Authenticator = (_state, headers) => {
  asked += 1;
  return Promise.resolve(
    headers.get("authorization") === "Bearer person"
      ? Actor.user({ id: NIL_UUID, email: "person@example.com", roles: [] })
      : Actor.anonymous(),
  );
};

function served(): ReturnType<typeof router> {
  const config = Config.default();
  config.webDir = webDir();
  return router(new AppState(config, [ownTokens(), keycloak()], people));
}

const FAR = { peer: { address: "203.0.113.9", port: 40000 } };
const NEAR = { peer: { address: "127.0.0.1", port: 40000 } };
const PAGE = { accept: "text/html,application/xhtml+xml" };

/// Everything a response says: status, every header and the body.
async function said(response: Response): Promise<string> {
  return `${response.status} ${JSON.stringify([...response.headers])} ${await response.text()}`;
}

describe("the Google-only sign-in lock", () => {
  test("a page load without a session goes to Google sign-in, keeping where it was going", async () => {
    enabled = true;
    const app = served();
    for (const path of ["/", "/people/123", "/docs?page=a%20b", "/index.html"]) {
      const response = await app.request(path, { headers: PAGE }, FAR);
      expect([path, response.status, response.headers.get("location")]).toEqual([
        path,
        303,
        `/api/auth/google/start?return=${encodeURIComponent(path)}`,
      ]);
      expect(await response.text()).toBe("");
    }
    const navigate = await app.request("/drive", { headers: { "sec-fetch-mode": "navigate" } }, FAR);
    expect(navigate.status).toBe(303);
  });

  test("every other call without a session gets a bare 401 that names nothing", async () => {
    enabled = true;
    const app = served();
    const calls: [string, RequestInit][] = [
      ["/app.js", {}],
      ["/favicon.ico", {}],
      ["/api/modules", {}],
      ["/api/openapi.json", {}],
      ["/api/v1/people", { headers: { authorization: "Bearer wrong" } }],
      ["/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } }],
      ["/healthz", {}],
      ["/kc/admin/master/console/", {}],
      ["/kc/realms/omz/account", {}],
      ["/vault/", {}],
      ["/s/share-link", {}],
      ["/", { method: "POST" }],
    ];
    for (const [path, init] of calls) {
      const response = await app.request(path, init, FAR);
      expect([path, await said(response)]).toEqual([path, `401 [["cache-control","no-store"]] `]);
    }
  });

  test("the sign-in round trip stays open", () => {
    for (const [method, path] of [
      ["GET", "/api/auth/google/start"],
      ["HEAD", "/api/auth/google/start"],
      ["GET", "/api/auth/callback"],
      ["GET", "/api/auth/providers"],
      ["POST", "/api/auth/handoff"],
      ["GET", "/api/auth/handoff/abc/open"],
      ["POST", "/api/auth/handoff/abc/claim"],
      ["POST", "/api/auth/logout"],
      ["GET", "/kc/realms/omz/protocol/openid-connect/auth"],
      ["GET", "/kc/realms/omz/protocol/openid-connect/logout"],
      ["GET", "/kc/realms/omz/broker/google/endpoint"],
      ["GET", "/kc/realms/omz/broker/google/login"],
      ["GET", "/kc/realms/omz/broker/after-first-broker-login"],
      ["GET", "/kc/realms/omz/broker/after-post-broker-login"],
      ["GET", "/kc/realms/omz/login-actions/authenticate"],
    ] as const) {
      expect([method, path, openUnderLock(method, path)]).toEqual([method, path, true]);
    }
    for (const [method, path] of [
      ["GET", "/api/auth/handoff"],
      ["GET", "/api/auth/login"],
      ["POST", "/api/auth/password"],
      ["GET", "/kc/realms/omz/account"],
      ["GET", "/kc/realms/omz/protocol/openid-connect/token"],
      ["GET", "/kc/admin/"],
      ["GET", "/api/auth/google/start/x"],
      ["GET", "/kc/realms/omz/broker/github/login"],
      ["GET", "/kc/realms/omz/broker/google/link"],
      ["GET", "/kc/realms/omz/broker/google/login/x"],
    ] as const) {
      expect([method, path, openUnderLock(method, path)]).toEqual([method, path, false]);
    }
  });

  test("a sign-in path passes the gate to its route", async () => {
    enabled = true;
    const response = await served().request("/api/auth/google/start", {}, FAR);
    expect(response.status).not.toBe(401);
  });

  test("every step of the Google round trip through Keycloak passes, so sign-in does not loop", async () => {
    enabled = true;
    const app = served();
    for (const path of [
      "/kc/realms/omz/protocol/openid-connect/auth?client_id=omz&kc_idp_hint=google",
      "/kc/realms/omz/broker/google/login?client_id=omz&tab_id=t&session_code=s",
      "/kc/realms/omz/broker/google/endpoint?state=s&code=c",
      "/kc/realms/omz/login-actions/first-broker-login?client_id=omz",
      "/kc/realms/omz/broker/after-first-broker-login?client_id=omz",
    ]) {
      const response = await app.request(path, { headers: { "sec-fetch-mode": "navigate", ...PAGE } }, FAR);
      expect([path, response.status === 303 && (response.headers.get("location") ?? "").startsWith("/api/auth/google/start")]).toEqual([
        path,
        false,
      ]);
      expect([path, response.status]).not.toEqual([path, 401]);
    }
  });

  test("a Keycloak page on an open path becomes a bare page that starts sign-in again", async () => {
    enabled = true;
    const app = served();
    for (const [path, status] of [
      ["/kc/realms/omz/broker/google/login", 400],
      ["/kc/realms/omz/login-actions/required-action", 400],
    ] as const) {
      const page = await app.request(path, { headers: { "sec-fetch-mode": "navigate", ...PAGE } }, FAR);
      const body = await page.text();
      expect([path, page.status, page.headers.get("x-powered-by"), page.headers.get("x-omz-version")]).toEqual([path, status, null, null]);
      expect([path, body.includes('href="/api/auth/google/start"'), body.includes("Keeper")]).toEqual([path, true, false]);
      // Any other call gets the bare status.
      expect([path, await said(await app.request(path, {}, FAR))]).toEqual([path, `${status} [["cache-control","no-store"]] `]);
    }
  });

  test("a redirect of the round trip passes with its cookie, and no open answer names the server's version", async () => {
    enabled = true;
    const app = served();
    const step = await app.request("/kc/realms/omz/protocol/openid-connect/auth?client_id=omz", { headers: PAGE }, FAR);
    expect([step.status, step.headers.get("location"), step.headers.get("set-cookie")]).toEqual([
      302,
      "https://accounts.example/o/auth?client_id=keeper",
      "KC_RESTART=r; Path=/kc/realms/omz/",
    ]);
    for (const answer of [step, await app.request("/api/auth/providers", {}, FAR)]) {
      expect(answer.headers.get("x-omz-version")).toBeNull();
    }
    // A signed-in caller still learns the version, so the apps notice an update.
    const signed = await app.request("/app.js", { headers: { authorization: "Bearer person" } }, FAR);
    expect(signed.headers.get("x-omz-version")).not.toBeNull();
  });

  test("a person signed in here sees a Keycloak page as Keycloak answered it", async () => {
    enabled = true;
    const headers = { authorization: "Bearer person", ...PAGE };
    const page = await served().request("/kc/realms/omz/login-actions/required-action", { headers }, FAR);
    expect([page.status, await page.text()]).toEqual([200, expect.stringContaining("Keeper")]);
  });

  test("with the lock off a Keycloak page is shown as Keycloak answered it", async () => {
    enabled = false;
    const page = await served().request("/kc/realms/omz/broker/google/login", { headers: PAGE }, FAR);
    expect([page.status, await page.text()]).toEqual([400, expect.stringContaining("Keeper")]);
    expect(page.headers.get("x-omz-version")).not.toBeNull();
  });

  test("the server's own health check from this machine still answers", async () => {
    enabled = true;
    expect((await served().request("/healthz", {}, NEAR)).status).toBe(200);
  });

  test("a refused sign-in lands on the refusal page, not on Google again", async () => {
    enabled = true;
    const response = await served().request("/?login_error=access_denied", { headers: PAGE }, FAR);
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("not allowed to sign in here");
  });

  test("a signed-in person's request asks the authenticator once, not once in the gate and again in the auth layer", async () => {
    enabled = true;
    const app = served();
    asked = 0;
    const page = await app.request("/people/123", { headers: { authorization: "Bearer person", ...PAGE } }, FAR);
    expect([page.status, asked]).toEqual([200, 1]);
  });

  test("a signed-in person gets everything as before", async () => {
    enabled = true;
    const app = served();
    const auth = { authorization: "Bearer person" };
    const page = await app.request("/people/123", { headers: { ...auth, ...PAGE } }, FAR);
    expect([page.status, await page.text()]).toEqual([200, "<html>shell</html>"]);
    const script = await app.request("/app.js", { headers: auth }, FAR);
    expect([script.status, await script.text()]).toEqual([200, "boot()"]);
  });

  test("with the lock off nothing changes", async () => {
    const calls: [string, RequestInit][] = [
      ["/", { headers: PAGE }],
      ["/app.js", {}],
      ["/healthz", {}],
      ["/api/modules", {}],
      ["/nothing", { method: "POST" }],
    ];
    enabled = false;
    const app = served();
    for (const [path, init] of calls) {
      const response = await app.request(path, init, FAR);
      expect([path, response.status]).not.toEqual([path, 401]);
      expect(response.headers.get("location")).toBeNull();
    }
    const page = await app.request("/", { headers: PAGE }, FAR);
    expect([page.status, await page.text()]).toEqual([200, "<html>shell</html>"]);
  });

  test("apps that sign in with a module's own tokens reach it, but never a page or page asset", async () => {
    enabled = true;
    const app = served();
    for (const [method, path, status] of [
      ["GET", "/vault/api/config", 200],
      ["POST", "/vault/identity/connect/token", 400],
    ] as const) {
      const response = await app.request(path, { method }, FAR);
      expect([path, response.status, await response.text()]).toEqual([path, status, expect.stringContaining("Keeper")]);
      // The answer does not name this server's version.
      expect(response.headers.get("x-omz-version")).toBeNull();
    }
    // Chat on the main host serves only callers signed in here, so it stays closed.
    for (const path of ["/chat/user_uploads/a.png", "/api/v1/chat/users/me"]) {
      expect([path, await said(await app.request(path, {}, FAR))]).toEqual([path, `401 [["cache-control","no-store"]] `]);
    }
    for (const path of ["/vault/", "/vault/app.js", "/vault/app.css", "/vault/favicon.ico", "/vault/%66avicon.ico", "/vault/manifest.webmanifest"]) {
      const response = await app.request(path, {}, FAR);
      expect([path, await said(response)]).toEqual([path, `401 [["cache-control","no-store"]] `]);
    }
    // A page load still goes to Google, and other API paths stay closed.
    expect((await app.request("/vault/", { headers: PAGE }, FAR)).status).toBe(303);
    expect(await said(await app.request("/api/v1/other", {}, FAR))).toBe(`401 [["cache-control","no-store"]] `);
    expect([ownAuth("/vault"), ownAuth("/vault/x"), ownAuth("/vaults"), ownAuth("/chat/x"), ownAuth("/api/v1/chat/x")]).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  });

  test("a page load is a GET or HEAD a browser navigates or that asks for HTML", () => {
    expect(pageLoad(new Request("http://x/", { headers: { "sec-fetch-mode": "navigate" } }))).toBe(true);
    expect(pageLoad(new Request("http://x/", { headers: PAGE }))).toBe(true);
    expect(pageLoad(new Request("http://x/", { method: "HEAD", headers: PAGE }))).toBe(true);
    expect(pageLoad(new Request("http://x/"))).toBe(false);
    expect(pageLoad(new Request("http://x/", { method: "POST", headers: PAGE }))).toBe(false);
  });
});
