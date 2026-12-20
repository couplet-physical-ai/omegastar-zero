import { afterAll, describe, expect, test } from "bun:test";

import { type Profile, Secret } from "../lib/profile/index.ts";
import {
  type AccountCommand,
  type PasskeysCommand,
  accountWith,
  browserSignIn,
  code,
  colons,
  hostOf,
  passwordSignIn,
  sessionFirst,
} from "./account.ts";
import { Client } from "./client.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { parseJson } from "./json.ts";

function failure(status: number, errorCode: string): Response {
  return Response.json({ error: { code: errorCode, message: errorCode } }, { status });
}

async function bodyOf(req: Request): Promise<unknown> {
  const raw = await req.text();
  return raw === "" ? null : parseJson(raw);
}

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function password(current: string | undefined, newPassword: string | undefined): AccountCommand {
  const value: { remove: boolean; current?: string; new?: string } = { remove: false };
  if (current !== undefined) value.current = current;
  if (newPassword !== undefined) value.new = newPassword;
  return { kind: "Password", value };
}

const never = (): string => {
  throw new Error("not asked");
};

const choseNew = (): string => "chosen";

async function login(req: Request): Promise<Response> {
  const body = await bodyOf(req);
  const pw = field(body, "password");
  const np = field(body, "new_password");
  if (pw === "pw" && np === undefined) return Response.json({ session: "omz_s_pw" });
  if (pw === "temporary" && np === undefined) {
    return failure(403, "password_change_required");
  }
  if (pw === "temporary" && np === "chosen") return Response.json({ session: "omz_s_chosen" });
  return failure(401, "invalid_credentials");
}

describe("account", () => {
  type Seen = string[];

  const servers: { stop(force?: boolean): unknown }[] = [];
  afterAll(() => {
    for (const s of servers) s.stop(true);
  });

  function taken(seen: Seen): string[] {
    return seen.splice(0, seen.length);
  }

  function server(seen: Seen): Client {
    const s = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { pathname } = new URL(req.url);
        const method = req.method;
        if (pathname === "/api/auth/login" && method === "POST") return login(req);
        if (pathname === "/api/auth/handoff" && method === "POST") {
          const body = await bodyOf(req);
          seen.push(`handoff ${jsonText(sortKeys(field(body, "method") ?? null))}`);
          const id = field(body, "method") === "google" ? "old" : "h1";
          return Response.json(
            { id, url: "https://work.example.com/open", poll_token: "pt" },
            { status: 201 },
          );
        }
        const claim = /^\/api\/auth\/handoff\/([^/]+)\/claim$/.exec(pathname);
        if (claim !== null && method === "POST") {
          expect(await bodyOf(req)).toEqual({ poll_token: "pt" });
          if (claim[1] === "old") return failure(410, "handoff_expired");
          seen.push("claim");
          if (seen.filter((c) => c === "claim").length < 3) {
            return Response.json({ status: "pending" }, { status: 202 });
          }
          return Response.json({ session: "omz_s_handoff" });
        }
        if (pathname === "/api/me/security" && method === "GET") {
          const has = !seen.some((c) => c === "no password");
          return Response.json({ password: has, passkeys: [] });
        }
        const record = async () => {
          const body = await bodyOf(req);
          seen.push(jsonText(sortKeys(body)));
          return Response.json({
            id: "p1",
            label: field(body, "label") ?? null,
            url: "https://work.example.com/kc/register",
          });
        };
        if (pathname === "/api/me/password" && (method === "POST" || method === "DELETE")) {
          return record();
        }
        if (pathname === "/api/me/passkeys" && method === "GET") {
          return Response.json({ items: [{ id: "p1", label: "Laptop" }], next_cursor: null });
        }
        if (pathname === "/api/me/passkeys/register" && method === "POST") return record();
        if (/^\/api\/me\/passkeys\/[^/]+$/.test(pathname) && (method === "PATCH" || method === "DELETE")) {
          return record();
        }
        return new Response("", { status: 404 });
      },
    });
    servers.push(s);
    return new Client({ url: `http://127.0.0.1:${s.port}` });
  }

  test("a temporary password is replaced at sign in", async () => {
    const client = server([]);
    expect(await passwordSignIn(client, "a@example.com", "pw", never)).toBe("omz_s_pw");
    expect(await passwordSignIn(client, "a@example.com", "temporary", choseNew)).toBe(
      "omz_s_chosen",
    );
    const refused = await passwordSignIn(client, "a@example.com", "temporary", never).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String((refused as Error).message)).toBe("not asked");
    const wrong = await passwordSignIn(client, "a@example.com", "no", never).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(code(wrong)).toBe("invalid_credentials");
  });

  const OPENED: string[] = [];

  function open(url: string): void {
    OPENED.push(url);
  }

  test("browser sign in opens the link and waits for the session", async () => {
    const seen: Seen = [];
    const client = server(seen);
    const session = await browserSignIn(client, "passkey", open, 0);
    expect(session).toBe("omz_s_handoff");
    expect(taken(seen)).toEqual(['handoff "passkey"', "claim", "claim", "claim"]);
    expect(OPENED).toContain("https://work.example.com/open");
    const expired = await browserSignIn(client, "google", open, 0).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(code(expired)).toBe("handoff_expired");
  });

  test("password commands send the session when there is one", () => {
    const both: Profile = {
      url: "https://work.example.com",
      apiKey: new Secret("omz_k_key"),
      session: new Secret("omz_s_session"),
    };
    const chosen = sessionFirst({ ...both });
    expect(chosen.apiKey).toBeUndefined();
    expect(chosen.session).toEqual(both.session);
    const keyOnly: Profile = { ...both };
    delete keyOnly.session;
    expect(sessionFirst({ ...keyOnly }).apiKey).toEqual(keyOnly.apiKey);
  });

  test("account commands call the api", async () => {
    const seen: Seen = [];
    const client = server(seen);
    const run = (command: AccountCommand) => accountWith(client, command, "Human", open);
    const shown = await run({ kind: "Show" });
    expect(shown).toContain("password");
    expect(await run(password("old", "new"))).toBe("Password changed.");
    expect(taken(seen)).toEqual(['{"current":"old","new":"new"}']);
    expect(
      (await run({ kind: "Password", value: { remove: true } })).startsWith("Password removed"),
    ).toBe(true);
    expect(taken(seen)).toEqual(["null"]);
    seen.push("no password");
    expect(await run(password("ignored", "first"))).toBe("Password set.");
    expect(taken(seen)).toEqual(["no password", '{"current":null,"new":"first"}']);
  });

  test("the current password is needed only when there is one", async () => {
    const seen: Seen = [];
    const client = server(seen);
    const run = (command: AccountCommand) => accountWith(client, command, "Human", open);
    const asked = await run(password(undefined, "new")).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(String((asked as Error).message)).toContain("--current");
    expect(taken(seen)).toEqual([]);
    seen.push("no password");
    expect(await run(password(undefined, "first"))).toBe("Password set.");
    expect(taken(seen)).toEqual(["no password", '{"current":null,"new":"first"}']);
  });

  test("passkey commands call the api", async () => {
    const seen: Seen = [];
    const client = server(seen);
    const run = (command: PasskeysCommand) =>
      accountWith(client, { kind: "Passkeys", command }, "Human", open);
    expect(await run({ kind: "List" })).toContain("Laptop");
    const added = await run({ kind: "Add" });
    expect(added).toContain("https://work.example.com/kc/register");
    expect(OPENED).toContain("https://work.example.com/kc/register");
    const renamed = await run({ kind: "Rename", id: "p1", label: "Work" });
    expect(renamed).toContain("Work");
    expect(await run({ kind: "Delete", id: "p1" })).toBe("Passkey deleted.");
    expect(taken(seen)).toEqual(["{}", '{"label":"Work"}', "null"]);
  });

  test("fingerprints print like openssl", () => {
    expect(colons("ab12cd")).toBe("AB:12:CD");
    expect(colons("")).toBe("");
  });

  test("hosts of urls", () => {
    const cases: [string, string][] = [
      ["https://203.0.113.7:7443", "203.0.113.7"],
      ["https://work.example.com/", "work.example.com"],
      ["https://[2001:db8::1]:7443/x", "2001:db8::1"],
      ["work.example.com", "work.example.com"],
    ];
    for (const [url, host] of cases) {
      expect(hostOf(url)).toBe(host);
    }
  });
});
