// The audit log under the Google-only lock: a refused Google sign-in writes one access.google_lock_refused entry,
// and a sign-in that gets in or does not finish writes none. Keycloak is faked as in lock-refusal.test.ts.
// One database serves the whole file; each test makes its own server state on it.

import { afterAll, beforeAll, expect, test } from "bun:test";

import { Config, settings } from "../../core/index.ts";
import { GOOGLE_SETTING, PUBLIC_URL_SETTING } from "./bootstrap.ts";
import { SECRET_SETTING } from "./kc.ts";
import { forgetLock, writeLock } from "./lock.ts";
import { app, state, TempDb } from "./testing.ts";

const SUB = "0190a000-0000-7000-8000-0000000000b1";

function part(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function jwt(claims: object): string {
  return `${part({ alg: "none" })}.${part(claims)}.sig`;
}

/// The email in Keycloak's tokens and Google's own claims, `undefined` when Keycloak has no Google token.
interface Account {
  email: string;
  google: { email: string; email_verified: boolean; hd?: string } | undefined;
}

/// A Keycloak whose code grant signs in `account` as `SUB`, made just now with no credentials.
function keycloak(account: Account) {
  const listener = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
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
        return Response.json({ id: SUB, email: account.email, createdTimestamp: Date.now() });
      }
      if (request.method === "GET" && url.pathname === `${user}/credentials`) return Response.json([]);
      if (request.method === "DELETE" && (url.pathname === user || url.pathname === `${user}/federated-identity/google`)) {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${listener.port}`, stop: () => listener.stop(true) };
}

let db: TempDb | null = null;
beforeAll(async () => {
  db = await TempDb.create();
});
afterAll(async () => {
  forgetLock();
  await db?.drop();
});

/// A server on the file's database with Google set up and the lock on for allowed.test, behind `kc`.
async function server(kc: ReturnType<typeof keycloak>) {
  if (db === null) return undefined;
  const config = Config.default();
  config.keycloak = { url: `${kc.url}/kc` };
  config.domain = "work.example.com";
  const st = await state(config, db);
  const sql = st.db().sql;
  await settings.set(sql, SECRET_SETTING, "s3cret");
  await settings.set(sql, GOOGLE_SETTING, true);
  await settings.set(sql, PUBLIC_URL_SETTING, "https://work.example.com");
  await writeLock(sql, { enabled: true, domains: ["allowed.test"] });
  forgetLock();
  return { routes: app(st), sql };
}

/// A Google sign-in through `routes`, answered by the callback.
async function signIn(routes: NonNullable<Awaited<ReturnType<typeof server>>>["routes"]): Promise<Response> {
  const start = await routes.request("/api/auth/google/start");
  const auth = new URL(start.headers.get("location") ?? "");
  return await routes.request(`/api/auth/callback?code=c&state=${auth.searchParams.get("state") ?? ""}`);
}

type Sql = NonNullable<Awaited<ReturnType<typeof server>>>["sql"];

async function refusals(sql: Sql) {
  return await sql.unsafe(
    "SELECT actor_kind, actor_id, target, data FROM omz.audit_log WHERE action = 'access.google_lock_refused' ORDER BY id",
  );
}

test("a refused sign-in writes one access.google_lock_refused entry with Google's address", async () => {
  const kc = keycloak({ email: "bob@other.test", google: { email: "bob@other.test", email_verified: true } });
  try {
    const made = await server(kc);
    if (made === undefined) return;
    const before = (await refusals(made.sql)).length;
    expect((await signIn(made.routes)).status).toBe(403);
    const rows = await refusals(made.sql);
    expect(rows.length).toBe(before + 1);
    const row = rows.at(-1);
    expect([row?.["actor_kind"], row?.["actor_id"], row?.["target"], row?.["data"]]).toEqual([
      "anonymous",
      null,
      "setting:access.google_lock",
      { email: "bob@other.test" },
    ]);
  } finally {
    kc.stop();
  }
});

test("a sign-in that gets in, or that does not finish, writes no refusal", async () => {
  const cases: [Account, number][] = [
    [{ email: "ann@allowed.test", google: { email: "ann@allowed.test", email_verified: true, hd: "allowed.test" } }, 303],
    [{ email: "dan@allowed.test", google: undefined }, 503],
  ];
  for (const [account, status] of cases) {
    const kc = keycloak(account);
    try {
      const made = await server(kc);
      if (made === undefined) return;
      const before = (await refusals(made.sql)).length;
      expect((await signIn(made.routes)).status).toBe(status);
      expect((await refusals(made.sql)).length).toBe(before);
    } finally {
      kc.stop();
    }
  }
});
