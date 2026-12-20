// A Google sign-in under the Google-only lock, against a fake Keycloak.
// Who gets in is decided on Google's own claims, read from the broker token Keycloak keeps.
// A refusal leaves nothing behind in Keycloak.
// One database serves the whole file; each test makes its own server state on it.

import { afterAll, beforeAll, expect, test } from "bun:test";

import { Config, settings } from "../../core/index.ts";
import { GOOGLE_SETTING, PUBLIC_URL_SETTING } from "./bootstrap.ts";
import { spec } from "./index.ts";
import { SECRET_SETTING } from "./kc.ts";
import { forgetLock, writeLock } from "./lock.ts";
import { app, stateWith, TempDb } from "./testing.ts";

const SUB = "0190a000-0000-7000-8000-0000000000b0";
const DAY_MS = 86_400_000;

function part(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(claims: object): string {
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

interface Account {
  /// The email in Keycloak's own tokens, which Keycloak marks verified when it trusts Google.
  email: string;
  /// What Google said in its ID token, as Keycloak keeps it; `undefined` when Keycloak has no Google token.
  google: { email: string; email_verified: boolean; hd?: string } | undefined;
  /// When Keycloak made the user (epoch ms), and how many passwords or passkeys it holds.
  created: number;
  credentials: number;
}

/// A Keycloak whose code grant signs in `account` as `SUB`, and that records every request.
function keycloak(account: Account) {
  const requests: string[] = [];
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(`${request.method} ${url.pathname}`);
      if (request.method === "POST" && url.pathname === "/kc/realms/omz/protocol/openid-connect/token") {
        const form = new URLSearchParams(await request.text());
        if (form.get("grant_type") === "client_credentials") return Response.json({ access_token: "admin", expires_in: 300 });
        return Response.json({
          access_token: jwt({ sub: SUB }),
          id_token: jwt({ sub: SUB, email: account.email, email_verified: true }),
        });
      }
      if (request.method === "GET" && url.pathname === "/kc/realms/omz/broker/google/token") {
        const google = account.google;
        if (google === undefined || request.headers.get("authorization") !== `Bearer ${jwt({ sub: SUB })}`) {
          return Response.json({ error: "invalid_token" }, { status: 400 });
        }
        return Response.json({ access_token: "google-at", id_token: jwt({ sub: "g-1", ...google }), token_type: "Bearer" });
      }
      const user = `/kc/admin/realms/omz/users/${SUB}`;
      if (request.method === "POST" && url.pathname === `${user}/logout`) return new Response(null, { status: 204 });
      if (request.method === "GET" && url.pathname === user) {
        return Response.json({ id: SUB, email: account.email, createdTimestamp: account.created });
      }
      if (request.method === "GET" && url.pathname === `${user}/credentials`) {
        return Response.json(Array.from({ length: account.credentials }, (_, i) => ({ id: `c${i}`, type: "password" })));
      }
      if (request.method === "DELETE" && (url.pathname === user || url.pathname === `${user}/federated-identity/google`)) {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${listener.port}`, requests, stop: () => listener.stop(true) };
}

let db: TempDb | null = null;
beforeAll(async () => {
  db = await TempDb.create();
});
afterAll(async () => {
  forgetLock();
  await db?.drop();
});

/// A server on the file's database with Google set up and the lock `on` for allowed.test, behind `kc`.
/// Access alone: the sign-in needs no other module, so the first test migrates only the core's and Access's tables.
async function server(kc: ReturnType<typeof keycloak>, on = true) {
  if (db === null) return undefined;
  const config = Config.default();
  config.keycloak = { url: `${kc.url}/kc` };
  config.domain = "work.example.com";
  const st = await stateWith(config, db, [spec()]);
  const sql = st.db().sql;
  await settings.set(sql, SECRET_SETTING, "s3cret");
  await settings.set(sql, GOOGLE_SETTING, true);
  await settings.set(sql, PUBLIC_URL_SETTING, "https://work.example.com");
  await writeLock(sql, { enabled: on, domains: ["allowed.test"] });
  forgetLock();
  return app(st);
}

/// A Google sign-in through `routes`: the start's redirect and the callback's answer.
async function signIn(routes: NonNullable<Awaited<ReturnType<typeof server>>>) {
  const start = await routes.request("/api/auth/google/start");
  const auth = new URL(start.headers.get("location") ?? "");
  const answer = await routes.request(`/api/auth/callback?code=c&state=${auth.searchParams.get("state") ?? ""}`);
  return { auth, answer };
}

const USER = `/kc/admin/realms/omz/users/${SUB}`;

test("Google's verified address in an allowed domain gets in, with the session and lock cookies", async () => {
  const kc = keycloak({ email: "ann@allowed.test", google: { email: "ann@allowed.test", email_verified: true, hd: "allowed.test" }, created: Date.now(), credentials: 0 });
  try {
    const routes = await server(kc);
    if (routes === undefined) return;
    const { auth, answer } = await signIn(routes);
    // While locked, Google shows its account chooser, so a refused person can pick another account.
    expect(auth.searchParams.get("prompt")).toBe("select_account");
    // Keycloak signs the person in again through Google even with a Keycloak session left in the browser.
    expect(auth.searchParams.get("max_age")).toBe("0");
    expect(answer.status).toBe(303);
    expect(answer.headers.getSetCookie().map((cookie) => cookie.split("=", 1)[0])).toEqual(["omz_session", "omz_lock"]);
    expect(kc.requests).toContain("GET /kc/realms/omz/broker/google/token");
    expect(kc.requests.filter((one) => one.includes(USER))).toEqual([]);
  } finally {
    kc.stop();
  }
});

for (const [name, account] of [
  ["another domain", { email: "bob@other.test", google: { email: "bob@other.test", email_verified: true } }],
  ["an address Google has not verified", { email: "carol@allowed.test", google: { email: "carol@allowed.test", email_verified: false, hd: "allowed.test" } }],
  ["a Google account outside the domain's Workspace", { email: "eve@allowed.test", google: { email: "eve@allowed.test", email_verified: true } }],
  ["another Workspace", { email: "fay@allowed.test", google: { email: "fay@allowed.test", email_verified: true, hd: "other.test" } }],
] as const) {
  test(`${name}: the bare page, and the user Keycloak made during this sign-in is removed`, async () => {
    const kc = keycloak({ ...account, created: Date.now(), credentials: 0 });
    try {
      const routes = await server(kc);
      if (routes === undefined) return;
      const { answer } = await signIn(routes);
      expect(answer.status).toBe(403);
      expect(answer.headers.getSetCookie()).toEqual([]);
      expect((await answer.text()).toLowerCase()).not.toContain("omegastar");
      expect(kc.requests).toContain(`POST ${USER}/logout`);
      expect(kc.requests).toContain(`DELETE ${USER}`);
      expect(kc.requests).not.toContain(`DELETE ${USER}/federated-identity/google`);
    } finally {
      kc.stop();
    }
  });
}

test("when Google's claims cannot be read, the sign-in does not finish and Keycloak's account and links stay", async () => {
  // A newcomer Keycloak just made and linked: a Keycloak hiccup must not remove them.
  const kc = keycloak({ email: "dan@allowed.test", google: undefined, created: Date.now(), credentials: 0 });
  try {
    const routes = await server(kc);
    if (routes === undefined) return;
    const { answer } = await signIn(routes);
    expect(answer.status).toBe(503);
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(await answer.text()).toContain("This sign-in did not finish.");
    expect(kc.requests).toContain(`POST ${USER}/logout`);
    expect(kc.requests.filter((one) => one.startsWith("DELETE"))).toEqual([]);
  } finally {
    kc.stop();
  }
});

test("an unverified Google address cannot take an existing person's account: refused, the link removed, the person kept", async () => {
  // A person with a password from before, whom Keycloak linked on the email alone and reports as verified.
  const kc = keycloak({
    email: "carol@allowed.test",
    google: { email: "carol@allowed.test", email_verified: false, hd: "allowed.test" },
    created: Date.now() - DAY_MS,
    credentials: 1,
  });
  try {
    const routes = await server(kc);
    if (routes === undefined) return;
    const { answer } = await signIn(routes);
    expect(answer.status).toBe(403);
    expect(answer.headers.getSetCookie()).toEqual([]);
    expect(kc.requests).toContain(`DELETE ${USER}/federated-identity/google`);
    expect(kc.requests).not.toContain(`DELETE ${USER}`);
  } finally {
    kc.stop();
  }
});

test("an app waiting on a refused sign-in hears at once that it ended", async () => {
  const kc = keycloak({ email: "bob@other.test", google: { email: "bob@other.test", email_verified: true }, created: Date.now(), credentials: 0 });
  try {
    const routes = await server(kc);
    if (routes === undefined) return;
    const made = await routes.request("/api/auth/handoff", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ method: "google" }),
    });
    const handoff = (await made.json()) as { id: string; url: string; poll_token: string };
    const claim = () =>
      routes.request(`/api/auth/handoff/${handoff.id}/claim`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ poll_token: handoff.poll_token }),
      });
    expect((await claim()).status).toBe(202);
    const open = await routes.request(new URL(handoff.url).pathname);
    const auth = new URL(open.headers.get("location") ?? "");
    expect(auth.searchParams.get("prompt")).toBe("select_account");
    const answer = await routes.request(`/api/auth/callback?code=c&state=${auth.searchParams.get("state") ?? ""}`);
    expect(answer.status).toBe(403);
    const ended = await claim();
    expect([ended.status, ((await ended.json()) as { error: { code: string } }).error.code]).toEqual([410, "handoff_expired"]);
  } finally {
    kc.stop();
  }
});

test("without the lock, Google sign-in asks for no account chooser and reads no Google token (as before)", async () => {
  const kc = keycloak({ email: "bob@other.test", google: undefined, created: Date.now(), credentials: 0 });
  try {
    const routes = await server(kc, false);
    if (routes === undefined) return;
    const { auth, answer } = await signIn(routes);
    expect([auth.searchParams.get("kc_idp_hint"), auth.searchParams.get("prompt")]).toEqual(["google", null]);
    expect(answer.status).toBe(303);
    expect(kc.requests).not.toContain("GET /kc/realms/omz/broker/google/token");
  } finally {
    kc.stop();
  }
});
