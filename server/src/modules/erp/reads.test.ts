// Reads that wait on the ERP less: document lists reuse which types a workflow covers for a minute,
// and a search asks for every type at once. Both answer, and fail, as the serial code did.

import "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { Actor, type AppState } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import { spec as peopleSpec } from "../people/index.ts";
import { encrypt } from "./crypto.ts";
import { reconfigure } from "./engine.ts";
import { spec } from "./index.ts";
import { update } from "./store.ts";

const PERSON = "0190b7a2-6c4e-7a00-8000-0000000000e1";

type Json = Record<string, unknown>;

/** A stand-in ERP: `rows` by doctype, each list waiting `delays` ms, failing with `failures` when set. */
class FakeErp {
  readonly calls: string[] = [];
  readonly rows = new Map<string, Json[]>();
  readonly delays = new Map<string, number>();
  readonly failures = new Map<string, number>();
  workflows: string[] = ["Purchase Order"];
  mostAtOnce = 0;
  private now = 0;
  readonly server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => this.answer(request),
  });

  private async answer(request: Request): Promise<Response> {
    const method = new URL(request.url).pathname.replace("/api/method/", "");
    const body = (await request.json().catch(() => ({}))) as Json;
    const doctype = typeof body["doctype"] === "string" ? body["doctype"] : "";
    const name = doctype === "" ? method : doctype;
    this.calls.push(name);
    this.now += 1;
    this.mostAtOnce = Math.max(this.mostAtOnce, this.now);
    try {
      await Bun.sleep(this.delays.get(name) ?? 0);
    } finally {
      this.now -= 1;
    }
    const failure = this.failures.get(name);
    if (failure !== undefined) return Response.json({ message: `${name} failed` }, { status: failure });
    if (method === "omz_bridge.api.workflows") return Response.json({ message: this.workflows });
    if (method === "frappe.client.get_list") return Response.json({ message: this.rows.get(doctype) ?? [] });
    return Response.json({ message: null });
  }

  count(name: string): number {
    return this.calls.filter((seen) => seen === name).length;
  }
}

/** An installed ERP at `erp` on a new database, with a key for `PERSON`; `null` without a test database. */
async function world(erp: FakeErp): Promise<{ state: AppState; app: ReturnType<typeof moduleApp>; close: () => Promise<void> } | null> {
  const temp = await TempDb.create();
  if (temp === null) return null;
  const actor = Actor.user({ id: PERSON, email: "ada@example.com", roles: ["erp:read"] });
  const state = testState([peopleSpec(), spec()], { authenticator: fixedAuthenticator(actor) });
  await state.attachDb(await temp.connect());
  await update(state, (engine) => {
    engine.phase = "installed";
    engine.enabled = true;
    engine.upstream = `127.0.0.1:${erp.server.port}`;
  });
  const sealed = await encrypt(state, new TextEncoder().encode("key:secret"));
  await state
    .db()
    .sql.unsafe(
      "INSERT INTO omz.erp_keys (person_id, erp_user, key_encrypted, permissions, roles) VALUES ($1, $2, $3, $4, $5)",
      [PERSON, "ada@example.com", Buffer.from(sealed), ["erp:read"], []] as never,
    );
  return {
    state,
    app: moduleApp(state, [spec()]),
    close: async () => {
      await state.db().close();
      await temp.drop();
    },
  };
}

async function call(app: ReturnType<typeof moduleApp>, path: string): Promise<[number, Json]> {
  const response = await app.request(path);
  return [response.status, (await response.json()) as Json];
}

const errorCode = (body: Json): unknown => (body["error"] as Json | undefined)?.["code"];

describe("ERP reads", () => {
  test.skipIf(process.env.OMZ_TEST_DATABASE_URL === undefined)(
    "a search asks every type at once, keeps the types' order, and the first type's error wins",
    async () => {
      const erp = new FakeErp();
      const made = await world(erp);
      try {
        if (made === null) return;
        erp.rows.set("Purchase Order", [{ name: "PO-1", supplier_name: "Acme", status: "Draft" }]);
        erp.rows.set("Purchase Invoice", [{ name: "PI-1", supplier_name: "Acme", status: "Unpaid" }]);
        erp.rows.set("Supplier", [{ name: "Acme", supplier_name: "Acme" }]);
        erp.rows.set("Item", [{ name: "ACME-1", item_name: "Acme widget" }]);
        // The first types answer last.
        const order = ["Purchase Order", "Purchase Invoice", "Sales Invoice", "Payment Entry", "Supplier", "Customer", "Item"];
        order.forEach((doctype, index) => erp.delays.set(doctype, (order.length - index) * 10));
        const [status, body] = await call(made.app, "/api/v1/erp/search?q=acme");
        expect(status).toBe(200);
        const hits = (body["items"] as Json[]).map((hit) => [hit["doctype"], hit["id"]]);
        expect(hits).toEqual([
          ["purchase_order", "PO-1"],
          ["bill", "PI-1"],
          ["supplier", "Acme"],
          ["item", "ACME-1"],
        ]);
        expect(erp.mostAtOnce).toBe(order.length);
        // The bill list fails late and the item list early; the bills come first, so their error wins.
        erp.failures.set("Item", 404);
        expect((await call(made.app, "/api/v1/erp/search?q=acme"))[0]).toBe(404);
        erp.failures.set("Purchase Invoice", 500);
        const [failed, refused] = await call(made.app, "/api/v1/erp/search?q=acme");
        expect([failed, errorCode(refused)]).toEqual([502, "upstream_error"]);
      } finally {
        erp.server.stop(true);
        await made?.close();
      }
    },
    30_000,
  );

  test.skipIf(process.env.OMZ_TEST_DATABASE_URL === undefined)(
    "lists ask which types a workflow covers once a minute, and reconfiguring forgets the answer",
    async () => {
      const erp = new FakeErp();
      const made = await world(erp);
      try {
        if (made === null) return;
        erp.rows.set("Purchase Order", [{ name: "PO-1", docstatus: 0, status: "Draft", supplier: "Acme" }]);
        const first = await call(made.app, "/api/v1/erp/purchase-orders");
        expect(first[0]).toBe(200);
        expect(await call(made.app, "/api/v1/erp/purchase-orders")).toEqual(first);
        await call(made.app, "/api/v1/erp/bills");
        expect(erp.count("omz_bridge.api.workflows")).toBe(1);
        // A kept answer still lets a failing ERP answer before a bad filter, as when it was asked first.
        const [bad, refusal] = await call(made.app, "/api/v1/erp/purchase-orders?status=nonsense");
        expect([bad, errorCode(refusal)]).toEqual([422, "erp_invalid"]);
        erp.failures.set("omz_bridge.api.workflows", 500);
        const [down, failure] = await call(made.app, "/api/v1/erp/purchase-orders?status=nonsense");
        expect([down, errorCode(failure)]).toEqual([502, "upstream_error"]);
        erp.failures.clear();
        // Reconfiguring the ERP forgets the answer, even when it fails partway, here for want of secrets.
        const asked = erp.count("omz_bridge.api.workflows");
        await expect(reconfigure(made.state)).rejects.toBeDefined();
        await call(made.app, "/api/v1/erp/purchase-orders");
        expect(erp.count("omz_bridge.api.workflows")).toBe(asked + 1);
      } finally {
        erp.server.stop(true);
        await made?.close();
      }
    },
    30_000,
  );
});
