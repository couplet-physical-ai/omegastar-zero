#!/usr/bin/env bun
// How the server reaches the engine as a person: accounts made and kept in line over Graph, and app tokens
// from the engine's admin command. Leavers are reached without a permission check, and nothing is asked of Keycloak
// but Drive's own token.
import { describe, expect, test } from "bun:test";

import { Config, Secret } from "../../core/index.ts";
import { Dsn } from "../setup/database.ts";
import { Secrets } from "../setup/serverfile.ts";
import { keycloak, Placement, Public } from "../setup/services.ts";
import { EngineAccounts, engineRole, mintedToken, type PersonFacts } from "./accounts.ts";
import { serverClient } from "./sso.ts";

const BASE = "http://engine.test:9200";
const TOKEN_URL = "http://keycloak.test/kc/realms/omz/protocol/openid-connect/token";
const APP = "app-1";
const ROLE_IDS: Record<string, string> = { Admin: "r-admin", User: "r-user", "User Light": "r-light", "Space Admin": "r-space" };

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const holding = (held: string[]) => (permission: string) => held.includes(permission);

interface Seen {
  method: string;
  url: string;
  body: string | null;
}

/** A fake engine Graph and token endpoint that records every call. */
function world(people: Record<string, PersonFacts | null>, existing: Record<string, { id: string; role: string | null; name?: string }> = {}) {
  const seen: Seen[] = [];
  const minted: string[] = [];
  const users = new Map(Object.entries(existing).map(([name, user]) => [name, { ...user }]));
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : null;
    seen.push({ method, url, body });
    if (url === TOKEN_URL) {
      expect(body).toContain("grant_type=client_credentials");
      return json({ access_token: "system-token", expires_in: 300 });
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer system-token");
    const path = url.slice(`${BASE}/graph`.length);
    if (path === "/v1.0/applications") {
      return json({ value: [{ id: APP, appRoles: Object.entries(ROLE_IDS).map(([displayName, id]) => ({ id, displayName })) }] });
    }
    const user = /^\/v1\.0\/users\/([^/]+)$/u.exec(path);
    if (user && method === "GET") {
      const found = users.get(decodeURIComponent(user[1] ?? ""));
      return found ? json({ id: found.id, displayName: found.name ?? "", mail: "" }) : json({ error: { code: "itemNotFound" } }, 404);
    }
    if (user && method === "PATCH") return new Response(null, { status: 204 });
    if (path === "/v1.0/users" && method === "POST") {
      const made = JSON.parse(body ?? "{}") as { onPremisesSamAccountName: string; displayName: string };
      users.set(made.onPremisesSamAccountName, { id: `oc-${made.onPremisesSamAccountName}`, role: null, name: made.displayName });
      return json({ id: `oc-${made.onPremisesSamAccountName}`, displayName: made.displayName }, 201);
    }
    const roles = /^\/v1\.0\/users\/([^/]+)\/appRoleAssignments(?:\/([^/]+))?$/u.exec(path);
    if (roles) {
      const holder = [...users.values()].find((u) => u.id === decodeURIComponent(roles[1] ?? ""));
      if (!holder) return json({}, 404);
      if (method === "GET") return json({ value: holder.role === null ? [] : [{ id: `as-${holder.role}`, appRoleId: holder.role }] });
      if (method === "DELETE") {
        holder.role = null;
        return new Response(null, { status: 204 });
      }
      holder.role = (JSON.parse(body ?? "{}") as { appRoleId: string }).appRoleId;
      return json({ id: `as-${holder.role}` }, 201);
    }
    return json({}, 404);
  }) as typeof fetch;
  const accounts = new EngineAccounts({
    base: BASE,
    tokenUrl: TOKEN_URL,
    clientId: "omz-drive",
    clientSecret: "s",
    facts: (person) => Promise.resolve(person in people ? (people[person] ?? null) : null),
    mint: (username) => {
      minted.push(username);
      return Promise.resolve(`word${minted.length} two three four five six`);
    },
    fetch: fetcher,
  });
  return { accounts, seen, minted, users };
}

const ADA: PersonFacts = { name: "Ada Example", email: "ada@example.com", role: "User" };

describe("engine accounts", () => {
  test("a person's first call makes their account with their role, then sends an app token as Basic auth", async () => {
    const { accounts, seen, minted, users } = world({ ada: ADA });
    const header = await accounts.authorization({ kind: "person", person: "ada" });
    expect(header).toBe(`Basic ${Buffer.from("ada:word1 two three four five six").toString("base64")}`);
    expect(minted).toEqual(["ada"]);
    expect(users.get("ada")).toEqual({ id: "oc-ada", role: "r-user", name: "Ada Example" });
    const made = seen.find((call) => call.method === "POST" && call.url.endsWith("/v1.0/users"));
    expect(JSON.parse(made?.body ?? "{}")).toEqual({ onPremisesSamAccountName: "ada", displayName: "Ada Example", mail: "ada@example.com" });
    // Cached: no new token, no Graph call.
    const calls = seen.length;
    expect(await accounts.authorization({ kind: "person", person: "ada" })).toBe(header);
    expect([minted.length, seen.length]).toEqual([1, calls]);
    // Refused by the engine: forgotten, and the next call makes a new one.
    accounts.forget({ kind: "person", person: "ada" });
    expect(await accounts.authorization({ kind: "person", person: "ada" })).not.toBe(header);
    expect(minted).toEqual(["ada", "ada"]);
  });

  test("two calls at once make one token", async () => {
    const { accounts, minted } = world({ ada: ADA });
    const [a, b] = await Promise.all([accounts.authorization({ kind: "person", person: "ada" }), accounts.authorization({ kind: "person", person: "ada" })]);
    expect(a).toBe(b);
    expect(minted).toEqual(["ada"]);
  });

  test("the engine role follows the person's Drive permission", async () => {
    const { accounts, users } = world({ ben: { name: "Ben Example", email: "ben@example.com", role: "Admin" } }, { ben: { id: "oc-ben", role: "r-light", name: "Ben Example" } });
    await accounts.authorization({ kind: "person", person: "ben" });
    expect(users.get("ben")?.role).toBe("r-admin");
  });

  test("someone without Drive access gets no token and no account", async () => {
    const { accounts, minted, users } = world({ guest: { name: "Gus Guest", email: null, role: null } });
    const refused = await accounts.authorization({ kind: "person", person: "guest" }).catch((error: unknown) => error);
    expect((refused as { code?: string }).code).toBe("drive_denied");
    const unknown = await accounts.authorization({ kind: "person", person: "nobody" }).catch((error: unknown) => error);
    expect((unknown as { code?: string }).code).toBe("drive_denied");
    expect(minted).toEqual([]);
    expect(users.size).toBe(0);
  });

  test("a leaver is reached with a token only: no permission check, no account made, no role changed", async () => {
    const { accounts, seen, minted } = world({}, { dee: { id: "oc-dee", role: "r-user" } });
    const header = await accounts.authorization({ kind: "person", person: "dee", leaver: true });
    expect(header.startsWith("Basic ")).toBe(true);
    expect(minted).toEqual(["dee"]);
    expect(seen.filter((call) => call.url.includes("/graph/"))).toEqual([]);
  });

  test("Drive itself is the client's service account", async () => {
    const { accounts, seen } = world({});
    expect(await accounts.authorization({ kind: "system" })).toBe("Bearer system-token");
    expect(seen.map((call) => call.url)).toEqual([TOKEN_URL]);
  });

  test("the token in the admin command's output, and the role each permission gives", () => {
    expect(mintedToken("App token created for ada\n token: amber delegate stretch seizing thrower amulet\n")).toBe("amber delegate stretch seizing thrower amulet");
    expect(mintedToken("error authenticating user: not found")).toBeNull();
    expect(engineRole(holding(["drive:admin", "drive:read"]))).toBe("Admin");
    expect(engineRole(holding(["drive:write", "drive:read"]))).toBe("User");
    expect(engineRole(holding(["drive:read"]))).toBe("User Light");
    expect(engineRole(holding([]))).toBeNull();
  });
});

describe("Keycloak stays as it was", () => {
  test("Keycloak runs with no feature flag, and Drive's client cannot exchange tokens", () => {
    const spec = keycloak(
      {
        dsn: Dsn.parse("postgres://omz:pw@10.0.0.9:5432/omz"),
        secrets: new Secrets("z", "r", "d", "m"),
        keycloakAdmin: new Secret("kcpw"),
        vaultToken: new Secret("vw"),
        public: Public.new(undefined, "203.0.113.7", 7443),
        push: [],
      },
      Placement.new(Config.default()),
    );
    const env = spec.containers[0]?.env.map(([key]) => key) ?? [];
    expect(env).not.toContain("KC_FEATURES");
    expect(env).not.toContain("KC_FEATURES_DISABLED");
    const client = serverClient("s");
    expect(client["attributes"]).toBeUndefined();
    expect([client["standardFlowEnabled"], client["directAccessGrantsEnabled"], client["serviceAccountsEnabled"]]).toEqual([false, false, true]);
  });
});
