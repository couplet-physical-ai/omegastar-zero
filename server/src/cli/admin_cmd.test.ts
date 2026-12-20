import { afterAll, describe, expect, test } from "bun:test";

import { Secret } from "../lib/profile/index.ts";
import { type AdminCommand, runWith } from "./admin_cmd.ts";
import { Client } from "./client.ts";
import { parseJson } from "./json.ts";

function local(req: Request): boolean {
  return req.headers.get("authorization") === "Local root";
}

function resetPassword(password: string | undefined): AdminCommand {
  const command: AdminCommand = {
    kind: "ResetPassword",
    email: " ADA@example.com ",
    permanent: false,
  };
  if (password !== undefined) command.password = password;
  return command;
}

async function failed(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error: unknown) => error,
  );
}

const clearPasskeys = (email: string): AdminCommand => ({ kind: "ClearPasskeys", email });

describe("admin_cmd", () => {
  const ADA = "0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4";

  const servers: { stop(force?: boolean): unknown }[] = [];
  afterAll(() => {
    for (const s of servers) s.stop(true);
  });

  function client(): Client {
    const s = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const { pathname } = url;
        if (pathname === "/api/v1/access/users" && req.method === "GET") {
          expect(local(req)).toBe(true);
          expect(url.searchParams.get("max")).toBe("100");
          const found =
            url.searchParams.get("search") === "ADA@example.com"
              ? [
                  { id: "0193a8c4-0000-7000-8000-000000000000", email: "ada.lovelace@example.com" },
                  { id: ADA, email: "ada@example.com" },
                ]
              : [];
          return Response.json({ items: found });
        }
        const reset = /^\/api\/v1\/access\/users\/([^/]+)\/password$/.exec(pathname);
        if (reset !== null && req.method === "POST") {
          expect(reset[1]).toBe(ADA);
          const body = (await req.json()) as Record<string, unknown>;
          const temporary = body.temporary ?? null;
          if (typeof body.password === "string") return Response.json({ temporary });
          return Response.json({ password: "made-up", temporary });
        }
        const clear = /^\/api\/v1\/access\/users\/([^/]+)\/passkeys$/.exec(pathname);
        if (clear !== null && req.method === "DELETE") {
          expect(clear[1]).toBe(ADA);
          return Response.json({ removed: 2 }, { status: 200 });
        }
        return new Response("", { status: 404 });
      },
    });
    servers.push(s);
    return Client.local({ url: `http://127.0.0.1:${s.port}` }, new Secret("Local root"));
  }

  test("reset password finds the exact email and prints the password once", async () => {
    const c = client();
    const human = (command: AdminCommand) => runWith(c, command, "Human");
    const madeUp = await human(resetPassword(undefined));
    expect(madeUp.startsWith("Temporary password for ADA@example.com: made-up\n")).toBe(true);
    expect(
      await human({ kind: "ResetPassword", email: "ADA@example.com", permanent: true }),
    ).toBe("New password for ADA@example.com: made-up");
    expect(await human(resetPassword("chosen"))).toBe("Password of ADA@example.com reset.");
    const json = await runWith(c, resetPassword(undefined), "Json");
    expect(parseJson(json)).toEqual({ password: "made-up", temporary: true });
    const missing: AdminCommand = {
      kind: "ResetPassword",
      email: "nobody@example.com",
      permanent: false,
    };
    const error = await failed(human(missing));
    expect((error as Error).message).toBe("no account has the email nobody@example.com");
  });

  test("clear passkeys reports how many", async () => {
    const c = client();
    expect(await runWith(c, clearPasskeys("ADA@example.com"), "Human")).toBe(
      "Removed 2 passkeys of ADA@example.com.",
    );
    const json = await runWith(c, clearPasskeys("ADA@example.com"), "Json");
    expect(parseJson(json)).toEqual({ removed: 2 });
    expect(await failed(runWith(c, clearPasskeys("bob@example.com"), "Human"))).toBeInstanceOf(Error);
  });
});
