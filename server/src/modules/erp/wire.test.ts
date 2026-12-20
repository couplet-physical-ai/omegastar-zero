// What reaches the ERP when a person writes a document: numbers go out as JSON numbers, as serde_json wrote them.

import { afterEach, describe, expect, test } from "bun:test";

import "./test-support.ts";

import { Actor } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { encrypt } from "./crypto.ts";
import { spec } from "./index.ts";
import { seal, secretsGenerate, update } from "./store.ts";

const PERSON = "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d";
let stops: Array<() => void> = [];

afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});

/** A fake ERP that answers inserts and updates with the doc it got, and records each body. */
function recordingErp(): { host: string; bodies: string[] } {
  const bodies: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const text = await request.text();
      if (request.method === "POST" || request.method === "PUT") bodies.push(text);
      if (request.method === "GET" && new URL(request.url).pathname.startsWith("/api/resource/Purchase")) {
        return Response.json({ data: { name: "PO-1", docstatus: 0, items: [] } });
      }
      return Response.json({ data: { name: "PO-1", docstatus: 0, items: [] } });
    },
  });
  stops.push(() => void server.stop(true));
  return { host: `127.0.0.1:${server.port}`, bodies };
}

describe("document writes on the wire", () => {
  test("a create and an update send qty 3 and rate 2.5 as numbers", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const actor = Actor.apiKey({ key_id: PERSON, owner: PERSON, scopes: ["erp:write"] });
    const state = testState([spec()], { authenticator: fixedAuthenticator(actor) });
    await state.attachDb(await temp.connect());
    try {
      const erp = recordingErp();
      const sealed = await seal(state, secretsGenerate());
      await update(state, (engine) => {
        engine.phase = "installed";
        engine.enabled = true;
        engine.upstream = erp.host;
        engine.secrets = sealed;
      });
      const key = await encrypt(state, new TextEncoder().encode("k:s"));
      await state
        .db()
        .pool()
        .unsafe("INSERT INTO omz.erp_keys (person_id, erp_user, key_encrypted, permissions) VALUES ($1, $2, $3, $4)", [
          PERSON,
          "bo@example.com",
          key,
          ["erp:write"],
        ]);
      const app = moduleApp(state);
      const body = JSON.stringify({ supplier: "S", required_by: "2027-01-05", lines: [{ item: "X", qty: 3, rate: "2.5" }] });
      const headers = { "content-type": "application/json" };
      expect((await app.request("/api/v1/erp/purchase-orders", { method: "POST", body, headers })).status).toBe(200);
      expect((await app.request("/api/v1/erp/purchase-orders/PO-1", { method: "PATCH", body, headers })).status).toBe(200);
      expect(erp.bodies).toHaveLength(2);
      for (const sent of erp.bodies) {
        const line = (JSON.parse(sent) as { items: Array<Record<string, unknown>> }).items[0];
        expect(line?.["qty"]).toBe(3);
        expect(line?.["rate"]).toBe(2.5);
        expect(sent).not.toContain('"value"');
      }
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });
});
