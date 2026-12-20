// Request headers as they reach modules through the real listener: sorted by name, and a header sent more than once
// arrives as one comma-joined value. Raw sockets write the duplicate header lines, which `fetch` would join first.
// The joined value is what the sign-in check and the task engine's webhook check read.

import { createHmac } from "node:crypto";
import net from "node:net";

import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { AppState, Config, Db, emptyOpenApi, type ModuleSpec, newId, type OmzEnv, setupAuthenticator, SocketAddr } from "../core/index.ts";
import { moduleApp, testState } from "../core/testing.ts";
import { Enabled } from "../modules/identity/kc.ts";
import { createApiKey, createSession } from "../modules/identity/store.ts";
import { spec as identitySpec } from "../modules/identity/index.ts";
import { app as identityApp, people, remember, stateWith, TempDb } from "../modules/identity/testing.ts";
import { spec as mentionsSpec } from "../modules/mentions/index.ts";
import { spec as notifySpec } from "../modules/notify/index.ts";
import { spec as peopleSpec } from "../modules/people/index.ts";
import { putSecret, spec as servicesSpec } from "../modules/services/index.ts";
import { PATH as HOOK_PATH, SECRET as HOOK_SECRET } from "../modules/tasks/hooks.ts";
import { spec as tasksSpec } from "../modules/tasks/index.ts";
import { type App, Handle, serveOn } from "./listen.ts";
import { router } from "./router.ts";

/** Serves `app` on a free loopback port with the plain listener and runs `work` against its port. */
async function serving(app: App, work: (port: number) => Promise<void>): Promise<void> {
  const handle = new Handle();
  const served = serveOn(SocketAddr.of("127.0.0.1", 0), app, { handle });
  try {
    const addr = await handle.listening();
    await work(addr.port);
  } finally {
    handle.shutdown();
    await served;
  }
}

/** Writes `request` as it is and answers the status and body the server sent before it closed the connection. */
function rawExchange(port: number, request: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      const text = Buffer.concat(chunks).toString("latin1");
      resolve({ status: Number(text.split(" ")[1]), body: text.slice(text.indexOf("\r\n\r\n") + 4) });
    });
    socket.write(request);
  });
}

/** The error code of a JSON error body, or `null` when the body is no error. */
function codeOf(body: string): string | null {
  return (JSON.parse(body) as { error?: { code: string } }).error?.code ?? null;
}

/** A module whose route answers the request headers it sees, in the order it sees them. */
function echoModule(): ModuleSpec {
  return {
    id: "echo",
    name: "Echo",
    defaultEnabled: true,
    migrations: null,
    routes: () => new Hono<OmzEnv>().get("/api/v1/echo/headers", (c) => c.json([...c.req.raw.headers])),
    openapi: emptyOpenApi,
  };
}

describe("request headers", () => {
  test("headers reach a module sorted by name, and a repeated header arrives as one comma-joined value", async () => {
    const app = router(new AppState(Config.default(), [echoModule()], setupAuthenticator));
    await serving(app, async (port) => {
      const { status, body } = await rawExchange(
        port,
        "GET /api/v1/echo/headers HTTP/1.1\r\nHost: x\r\nzeta: 1\r\nx-twice: first\r\nalpha: 2\r\n" +
          "x-twice: second\r\nConnection: close\r\n\r\n",
      );
      expect(status).toBe(200);
      expect(JSON.parse(body)).toEqual([
        ["alpha", "2"],
        ["connection", "close"],
        ["host", "x"],
        ["x-twice", "first, second"],
        ["zeta", "1"],
      ]);
    });
  });

  test("a request with two Authorization headers is not signed in", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const state = await stateWith(Config.default(), db, [identitySpec(), people()]);
    try {
      const owner = newId();
      remember(owner, ["admin"], Enabled.Yes);
      const key = (await createApiKey(state, owner, "ci", ["people:read"])).token;
      const session = await createSession(state, owner);
      await serving(identityApp(state), async (port) => {
        const me = (lines: string[]): Promise<{ status: number; body: string }> =>
          rawExchange(port, `GET /api/me HTTP/1.1\r\nHost: x\r\n${lines.map((l) => `${l}\r\n`).join("")}Connection: close\r\n\r\n`);
        // Each credential alone signs in.
        expect((await me([`Authorization: Bearer ${key}`])).status).toBe(200);
        expect((await me([`Authorization: Bearer ${session}`])).status).toBe(200);
        for (const lines of [
          [`Authorization: Bearer ${key}`, `Authorization: Bearer ${key}`],
          [`Authorization: Bearer ${session}`, `Authorization: Bearer ${session}`],
          [`Authorization: Bearer ${key}`, `Authorization: Bearer ${session}`],
        ]) {
          const { status, body } = await me(lines);
          expect([status, codeOf(body)]).toEqual([401, "unauthorized"]);
        }
      });
    } finally {
      await state.db().close();
    }
  });

  test("a webhook that sends its x-kaneo-signature header twice fails the check", async () => {
    await using db = await TempDb.create();
    if (db === null) return;
    const state = testState([peopleSpec(), notifySpec(), tasksSpec(), servicesSpec(), mentionsSpec()]);
    await state.attachDb(await Db.connect(db.url));
    try {
      const key = "a-webhook-secret";
      await putSecret(state, "tasks", HOOK_SECRET, key);
      const body = "{}";
      const signature = createHmac("sha256", key).update(body).digest("hex");
      await serving(moduleApp(state, [tasksSpec()]), async (port) => {
        const hook = (lines: string[]): Promise<{ status: number; body: string }> =>
          rawExchange(
            port,
            `POST ${HOOK_PATH} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n` +
              `${lines.map((l) => `${l}\r\n`).join("")}Connection: close\r\n\r\n${body}`,
          );
        // Signed once, the event passes the check and goes on to the engine, which this test has not set up.
        const once = await hook([`x-kaneo-signature: ${signature}`]);
        expect([once.status, codeOf(once.body)]).toEqual([503, "tasks_not_set_up"]);
        const twice = await hook([`x-kaneo-signature: ${signature}`, `x-kaneo-signature: ${signature}`]);
        expect([twice.status, codeOf(twice.body)]).toEqual([401, "unauthorized"]);
      });
    } finally {
      await state.db().close();
    }
  });
});
