// Removing the mail server sends Sign back to signing links: the app's info says so and a send goes out as links.
// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import { MOCKED, personApp } from "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { Actor, settings } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import type { State } from "./engine.ts";

const { setSmtp, SMTP_SETTING, stateDefault } = await import("./engine.ts");

const SERVER = {
  host: "smtp.example.com",
  port: 587,
  secure: false,
  from_address: "sign@example.com",
  password: "pw",
};

/** A draft with one signer who has a field, in Documenso's shape. */
function draft(): Record<string, unknown> {
  return {
    id: 41,
    envelopeId: "envelope_41",
    title: "Lease",
    status: "DRAFT",
    source: "DOCUMENT",
    templateId: null,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:00.000Z",
    completedAt: null,
    documentMeta: { signingOrder: "PARALLEL", distributionMethod: "NONE", subject: null, message: null },
    user: { id: 1, name: "Ada", email: "ada@example.com" },
    recipients: [
      {
        id: 100,
        name: "Jordan Example",
        email: "jordan@example.com",
        role: "SIGNER",
        signingOrder: 1,
        signingStatus: "NOT_SIGNED",
        readStatus: "NOT_OPENED",
        token: "tok-100",
      },
    ],
    fields: [
      {
        id: 500,
        recipientId: 100,
        type: "SIGNATURE",
        page: 1,
        positionX: 10,
        positionY: 10,
        width: 20,
        height: 5,
        inserted: false,
        fieldMeta: null,
      },
    ],
  };
}

describe("sign after the mail server is removed", () => {
  test("info reports email again only while a mail server is set", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const { spec } = await import("./index.ts");
    // The services module keeps the mail password.
    const specs = MOCKED.has("../services/index.ts") ? [] : [(await import("../services/index.ts")).spec()];
    const state = testState([...specs, spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) });
    await state.attachDb(await temp.connect());
    try {
      // Installed but stopped, so a reconfigure stores the setting without starting the engine.
      const installed: State = { ...stateDefault(), phase: "installed", enabled: false };
      await settings.set(state.db().sql, "sign.engine", installed);
      const app = moduleApp(state);
      const reconfigure = async (body: unknown) =>
        (
          await app.request("/api/v1/sign/admin/reconfigure", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          })
        ).status;
      const info = async () => {
        const res = await app.request("/api/v1/sign/info");
        return [res.status, ((await res.json()) as { email?: boolean }).email] as const;
      };
      expect(await info()).toEqual([200, false]);
      expect(await reconfigure({ smtp: SERVER })).toBe(200);
      expect(await info()).toEqual([200, true]);
      // An empty host removes the server.
      expect(await reconfigure({ smtp: { host: "" } })).toBe(200);
      expect(await info()).toEqual([200, false]);
      const rows = await state.db().sql.unsafe("SELECT key FROM omz.settings WHERE key = $1", [SMTP_SETTING]);
      expect(rows.length).toBe(0);
      // Later reconfigures still work.
      expect(await reconfigure({})).toBe(200);
      expect(await info()).toEqual([200, false]);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  test("a send after the removal shares links and refuses email", async () => {
    const distributed: unknown[] = [];
    const engine = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname.replace(/^\/api\/v2/u, "");
        if (request.method === "GET" && path === "/document/41") return Response.json(draft());
        if (request.method === "POST" && path === "/document/distribute") {
          distributed.push(await request.json());
          return Response.json(draft());
        }
        return Response.json({ message: "not found" }, { status: 404 });
      },
    });
    const signed = await personApp(`127.0.0.1:${engine.port}`);
    try {
      if (signed === null) return;
      const send = async (body: unknown) => {
        const res = await signed.app.request("/api/v1/sign/documents/41/send", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        return [res.status, await res.json()] as const;
      };
      await setSmtp(signed.state, SERVER);
      expect((await send({ distribution: "email" }))[0]).toBe(200);
      expect(distributed).toEqual([{ documentId: 41, meta: { distributionMethod: "EMAIL" } }]);

      await setSmtp(signed.state, null);
      distributed.length = 0;
      expect(await send({ distribution: "email" })).toEqual([
        422,
        { error: expect.objectContaining({ code: "sign_invalid", message: expect.stringMatching(/^distribution: /u) }) },
      ]);
      expect(distributed).toEqual([]);
      expect((await send({}))[0]).toBe(200);
      expect((await send({ distribution: "link" }))[0]).toBe(200);
      expect(distributed).toEqual([
        { documentId: 41, meta: { distributionMethod: "NONE" } },
        { documentId: 41, meta: { distributionMethod: "NONE" } },
      ]);
    } finally {
      engine.stop(true);
      await signed?.close();
    }
  });
});
