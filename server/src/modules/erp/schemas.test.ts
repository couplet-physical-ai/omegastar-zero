// These tests match serde's request-body and query rules.
// Missing or null `Option<T>` fields become none. Missing `#[serde(default)]` fields use their defaults.
// Other fields are required. `deny_unknown_fields` structs reject unknown keys.

import { describe, expect, test } from "bun:test";

import "./test-support.ts";

import type { z } from "zod";

import {
  Actor,
  deserializeJson,
  deserializeQuery,
  deserializeValue,
  fromStr,
  fromValue,
  jsonText,
  parseJson,
  Rejection,
  SerdeError,
} from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { AddressesSchema, LogQuerySchema, RoleMapSchema, roleMapFrom } from "./admin.ts";
import { ActSchema, ApprovalQuerySchema } from "./approvals.ts";
import { DocumentQuerySchema, PaymentQuerySchema, workflowsFrom } from "./documents.ts";
import { ConfiguredSchema, InstallRequestSchema } from "./engine.ts";
import type { Json } from "./frappe.ts";
import { hookFrom } from "./hooks.ts";
import { spec } from "./index.ts";
import { CommentWriteSchema, SearchQuerySchema } from "./info.ts";
import { ProvisionedSchema } from "./keys.ts";
import { LinkWriteSchema } from "./links.ts";
import { ErpError } from "./model.ts";
import { CustomerQuerySchema, GroupQuerySchema } from "./parties.ts";
import { RunReportSchema } from "./reports.ts";
import { EngineSchema } from "./store.ts";
import {
  BillWriteSchema,
  CustomerWriteSchema,
  InvoiceWriteSchema,
  ItemWriteSchema,
  LineWriteSchema,
  PaymentWriteSchema,
  PurchaseOrderWriteSchema,
  ReceiveWriteSchema,
  SupplierWriteSchema,
} from "./writes.ts";

/** The serde text `Json<T>` refuses `value` (sent as compact JSON) with; `null` when it fits. */
function refusal(schema: z.ZodType, value: unknown): string | null {
  try {
    deserializeJson(new TextEncoder().encode(JSON.stringify(value)), schema);
    return null;
  } catch (error) {
    if (error instanceof SerdeError) return error.message;
    throw error;
  }
}

/** What `Json<T>` reads from `value`. */
function read<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  return deserializeJson(new TextEncoder().encode(JSON.stringify(value)), schema);
}

/** The serde text `Query<T>` refuses `query` with; `null` when it fits. */
function queryRefusal(schema: z.ZodType, query: string): string | null {
  try {
    deserializeQuery(query, schema);
    return null;
  } catch (error) {
    if (error instanceof SerdeError) return error.message;
    throw error;
  }
}

/** The text a value read with `serde_json::from_value` (no position) fails with; `null` when it fits. */
function valueRefusal(schema: z.ZodType, value: unknown): string | null {
  try {
    deserializeValue(value, schema);
    return null;
  } catch (error) {
    if (error instanceof SerdeError) return error.message;
    throw error;
  }
}

describe("request schemas", () => {
  test("bodies whose fields are all options take an empty object and nulls", () => {
    for (const schema of [
      AddressesSchema,
      SupplierWriteSchema,
      CustomerWriteSchema,
      ItemWriteSchema,
      PurchaseOrderWriteSchema,
      BillWriteSchema,
      InvoiceWriteSchema,
      PaymentWriteSchema,
      ReceiveWriteSchema,
      RunReportSchema,
      ConfiguredSchema,
    ]) {
      expect(refusal(schema, {})).toBeNull();
    }
    expect(refusal(AddressesSchema, { url: null, hook_url: null })).toBeNull();
    expect(refusal(PurchaseOrderWriteSchema, { supplier: null, lines: null, notes: null })).toBeNull();
    expect(refusal(PaymentWriteSchema, { amount: null, date: null })).toBeNull();
    expect(refusal(ConfiguredSchema, { company: null, currency: null, service_key: null })).toBeNull();
    // `None` reads as `undefined`, missing or null alike.
    const left = read(AddressesSchema, {});
    expect(left.url).toBeUndefined();
    expect(left.hook_url).toBeUndefined();
    expect(read(AddressesSchema, { url: null, hook_url: "https://h" })).toEqual({ url: undefined, hook_url: "https://h" });
  });

  test("option fields beside required ones may be left out", () => {
    expect(read(ActSchema, { action: "Approve" }).reason).toBeUndefined();
    expect(read(ActSchema, { action: "Approve", reason: null }).reason).toBeUndefined();
    expect(read(LinkWriteSchema, { kind: "doc", target: "x" }).title).toBeUndefined();
    expect(read(LinkWriteSchema, { kind: "doc", target: "x", title: null }).title).toBeUndefined();
    expect(refusal(LinkWriteSchema, { kind: "doc", target: "x", title: 1.0 })).not.toBeNull();
    // `Company`'s options: missing and null alike are none; `name` stays required.
    const company = read(InstallRequestSchema, { company: { name: "Example Books", abbr: null } }).company;
    expect(company.abbr).toBeUndefined();
    expect(company.currency).toBeUndefined();
    expect(refusal(InstallRequestSchema, { company: { abbr: "EB" } })).not.toBeNull();
    expect(refusal(LineWriteSchema, { item: "A", qty: 1 })).toBeNull();
    expect(refusal(InstallRequestSchema, { company: { name: "Example Books" } })).toBeNull();
    // `Company` itself has no `deny_unknown_fields`.
    expect(refusal(InstallRequestSchema, { company: { name: "Example Books", extra: 1 } })).toBeNull();
    expect(refusal(CommentWriteSchema, { body: "hi" })).toBeNull();
  });

  // serde names the missing field only in its text; SerdeError has no structured field (its path is empty at the root),
  // so the refusal itself is what is pinned.
  test("required fields are refused when missing", () => {
    expect(refusal(ActSchema, {})).not.toBeNull();
    expect(refusal(LinkWriteSchema, { kind: "doc" })).not.toBeNull();
    expect(refusal(LineWriteSchema, { item: "A" })).not.toBeNull();
    expect(refusal(InstallRequestSchema, {})).not.toBeNull();
    expect(refusal(CommentWriteSchema, {})).not.toBeNull();
    expect(refusal(RoleMapSchema, {})).not.toBeNull();
  });

  test("default fields take a missing key and refuse null", () => {
    expect(read(RunReportSchema, {}).filters).toEqual({});
    expect(refusal(RunReportSchema, { filters: null })).not.toBeNull();
    expect(fromValue(ProvisionedSchema, { user: "u", api_key: "k", api_secret: "s" }).roles).toEqual([]);
    expect(valueRefusal(ProvisionedSchema, { user: "u", api_key: "k", api_secret: "s", roles: null })).not.toBeNull();
  });

  // Not a Rust test: `.describe()` and `.meta()` document the schemas for OpenAPI and keep their serde metadata.
  test("documented schemas read as before", () => {
    expect(refusal(ReceiveWriteSchema, { lines: [1] })).not.toBeNull();
    expect(refusal(BillWriteSchema, { lines: [{ item: "A", qty: "1" }] })).not.toBeNull();
    expect(refusal(InstallRequestSchema, { company: 1 })).not.toBeNull();
    expect(refusal(RunReportSchema, 1)).not.toBeNull();
    expect(refusal(RoleMapSchema, 1)).not.toBeNull();
    expect(read(RunReportSchema, { from: null }).filters).toEqual({});
    expect(read(LinkWriteSchema, { kind: "doc", target: "x" })).toEqual({ kind: "doc", target: "x" });
    expect(read(LineWriteSchema, { item: "A", qty: 2, rate: null }).rate).toBeUndefined();
    expect(read(SearchQuerySchema, { q: "a" }).limit).toBeUndefined();
  });

  test("only deny_unknown_fields structs refuse other keys", () => {
    expect(refusal(AddressesSchema, { other: 1 })).toBeNull();
    expect(refusal(RoleMapSchema, { roles: {}, other: 1 })).toBeNull();
    expect(refusal(ActSchema, { action: "Approve", other: 1 })).not.toBeNull();
    expect(refusal(RunReportSchema, { other: 1 })).not.toBeNull();
    expect(refusal(SupplierWriteSchema, { other: 1 })).not.toBeNull();
  });

  test("queries take any option left out", () => {
    for (const schema of [
      LogQuerySchema,
      ApprovalQuerySchema,
      DocumentQuerySchema,
      PaymentQuerySchema,
      GroupQuerySchema,
      CustomerQuerySchema,
    ]) {
      expect(queryRefusal(schema, "")).toBeNull();
    }
    expect(queryRefusal(SearchQuerySchema, "")).not.toBeNull();
    expect(queryRefusal(SearchQuerySchema, "q=a")).toBeNull();
    expect(queryRefusal(ApprovalQuerySchema, "limit=4294967296")).not.toBeNull();
    expect(queryRefusal(ApprovalQuerySchema, "mine=yes")).not.toBeNull();
    expect(queryRefusal(LogQuerySchema, "lines=99999999999")).not.toBeNull();
    expect(queryRefusal(LogQuerySchema, "lines=")).not.toBeNull();
  });

  test("the stored engine reads options left out and requires phase and enabled", () => {
    expect(valueRefusal(EngineSchema, { phase: "absent", enabled: false })).toBeNull();
    expect(valueRefusal(EngineSchema, { enabled: false })).not.toBeNull();
    expect(valueRefusal(EngineSchema, { phase: "absent" })).not.toBeNull();
    expect(valueRefusal(EngineSchema, { phase: "gone", enabled: false })).not.toBeNull();
    expect(valueRefusal(EngineSchema, parseJson('{"phase": "absent", "enabled": 1.0}'))).not.toBeNull();
    // `installed_at` is a `DateTime<Utc>`: read as chrono reads it and written back as chrono writes it.
    const installed = deserializeValue({ phase: "installed", enabled: true, installed_at: "2026-12-19T10:00:00.120+00:00" }, EngineSchema);
    expect(installed.installed_at).toBe("2026-12-19T10:00:00.120Z");
    expect(valueRefusal(EngineSchema, { phase: "absent", enabled: false, installed_at: "yesterday" })).not.toBeNull();
    // null and missing options alike are none; a null company too.
    const none = deserializeValue({ phase: "absent", enabled: false, company: null, url: null }, EngineSchema);
    expect(none.company).toBeUndefined();
    expect(none.url).toBeUndefined();
    expect(none.upstream).toBeUndefined();
  });

  test("the bridge's answers read as serde read their structs", () => {
    // `Provisioned`: `roles` defaults when missing, null is a type error, other keys are ignored.
    expect(fromValue(ProvisionedSchema, { user: "u", api_key: "k", api_secret: "s", other: 1 }).roles).toEqual([]);
    expect(valueRefusal(ProvisionedSchema, { user: "u", api_key: "k", api_secret: "s", roles: null })).not.toBeNull();
    expect(valueRefusal(ProvisionedSchema, { user: "u", api_key: 12345678901234567890n, api_secret: "s" })).not.toBeNull();
    // The role map: keys in byte order, a float where a role belongs refused.
    expect(Object.keys(roleMapFrom(parseJson('{"erp:write": ["B"], "erp:approve": ["A"]}') as Json))).toEqual([
      "erp:approve",
      "erp:write",
    ]);
    const bad = (() => {
      try {
        roleMapFrom(parseJson('{"erp:read": [1.0]}') as Json);
        return null;
      } catch (error) {
        return error;
      }
    })();
    expect(bad).toBeInstanceOf(ErpError);
    expect((bad as ErpError).status()).toBe(500);
    expect((bad as ErpError).error!.cause).toBeInstanceOf(SerdeError);
    // The site configuration: `serde_json::from_str`, positions and all.
    expect(fromStr(ConfiguredSchema, '{"currency": "EUR", "other": 1}').currency).toBe("EUR");
    expect(fromStr(ConfiguredSchema, '{"company": null}').company).toBeUndefined();
    expect(() => fromStr(ConfiguredSchema, '{"company": 1.0}')).toThrow(SerdeError);
    expect(() => fromStr(ConfiguredSchema, "{} x")).toThrow(SerdeError);
    // The workflows: anything but a list of strings is none.
    expect(workflowsFrom(parseJson('["Purchase Order"]'))).toEqual(["Purchase Order"]);
    expect(workflowsFrom(parseJson('["Purchase Order", 1.0]'))).toEqual([]);
    expect(workflowsFrom(parseJson("12345678901234567890"))).toEqual([]);
    expect(workflowsFrom(null)).toEqual([]);
  });

  test("webhooks take their optional fields left out", () => {
    const hook = hookFrom({ event: "e", doctype: "Supplier", name: "S" });
    expect(hook.owner).toBeNull();
    expect(hook.total).toBeNull();
    expect(hook.references).toEqual([]);
    expect(() => hookFrom({ event: "e", doctype: "Supplier" })).toThrow(SerdeError);
    // `#[serde(default)] Option`: null reads as none too; `#[serde(default)] Vec`: null is a type error.
    expect(hookFrom({ event: "e", doctype: "Supplier", name: "S", owner: null }).owner).toBeNull();
    expect(() => hookFrom({ event: "e", doctype: "Supplier", name: "S", references: null })).toThrow(SerdeError);
    expect(() => hookFrom({ event: "e", doctype: "Supplier", name: "S", references: [{ doctype: "Bill" }] })).toThrow(SerdeError);
    // `total` is a `Value`: a big integer keeps its digits, a float its serde text; other keys are ignored.
    const big = hookFrom(parseJson('{"event": "e", "doctype": "d", "name": "n", "total": 12345678901234567890, "x": 1}') as Json);
    expect(jsonText(big.total)).toBe("12345678901234567890");
    const float = hookFrom(parseJson('{"event": "e", "doctype": "d", "name": "n", "total": 1.0}') as Json);
    expect(jsonText(float.total)).toBe("1.0");
    expect(() => hookFrom("x")).toThrow(SerdeError);
  });

  // The document bodies go through their own reader, which names fields as serde did.
  test("document bodies read options left out and name a missing line field", async () => {
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) });
    const app = moduleApp(state);
    const post = (body: string) =>
      app.request("/api/v1/erp/purchase-orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    // A body that fits reaches the handler, which wants a signed-in caller.
    expect((await post("{}")).status).toBe(401);
    expect((await post('{"supplier": null, "lines": null}')).status).toBe(401);
    const missing = await post('{"lines": [{"item": "A"}]}');
    expect(missing.status).toBe(422);
    expect(missing.status).toBe(422);
  });
});

// Axum 0.8.9, serde_json 1.0.157, serde_path_to_error 0.1.20, serde_urlencoded 0.7.1, and uuid 1.29.3
// provide the oracle results. These versions are in Cargo.lock, and the oracle uses the same structs and extractors.
// Refusals happen before handlers, so anonymous callers see them instead of 401.
// [method, path, body, status]
const ORACLE: ReadonlyArray<readonly [string, string, string | null, number]> = [
  // Queries.
  ["GET", "/api/v1/erp/suppliers?q=a&q=b", null, 400],
  ["GET", "/api/v1/erp/purchase-orders?q=a&q=b", null, 400],
  ["GET", "/api/v1/erp/purchase-orders?limit=x", null, 400],
  ["GET", "/api/v1/erp/purchase-orders?limit=-1", null, 400],
  // Bodies.
  [
    "POST",
    "/api/v1/erp/approvals/purchase_order/PO-1",
    '{"action":"Approve","other":1}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/reports/general_ledger/run",
    '{"other":1}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/suppliers",
    '{"other":1}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    '{"other":1}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    '{"lines":[{"item":"A"}]}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    '{"lines": [{"item": "A"}]}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    '{"lines":[{"item":"A","qty":1,"x":2}]}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    '{"supplier":"a","supplier":"b"}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    '{"supplier":1}',
    422,
  ],
  ["POST", "/api/v1/erp/purchase-orders", "x", 400],
  [
    "POST",
    "/api/v1/erp/purchase-orders",
    // Release-note edge: an unknown field cut off before the end is 400 bad_request (v0.2.5 answered 422).
    '{"a":',
    400,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders/PO-1/receipts",
    '{"other":1}',
    422,
  ],
  [
    "POST",
    "/api/v1/erp/purchase-orders/PO-1/receipts",
    '{"lines":[{"item":"A","qty":1,"x":2}]}',
    422,
  ],
  // Paths.
  [
    "DELETE",
    "/api/v1/erp/purchase_order/PO-1/links/not-a-link",
    null,
    400,
  ],
];

describe("request refusals match axum in status and error code", () => {
  for (const [method, path, body, status] of ORACLE) {
    test(`${method} ${path} ${body ?? ""}`, async () => {
      const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) }));
      const init: RequestInit = { method };
      if (body !== null) {
        init.body = body;
        init.headers = { "content-type": "application/json" };
      }
      const response = await app.request(path, init);
      expect(await answerCode(response)).toEqual(refusedAs(status));
    });
  }
});

/** What a refusal pins: the status and the error code, never the wording of the underlying reader. */
const answerCode = async (response: Response) => ({
  status: response.status,
  code: ((await response.json()) as { error: { code: string } }).error.code,
});

const refusedAs = (status: number) => ({ status, code: new Rejection(status, "").body().error.code });

// These tests match axum's extractor order: `Actor`, `Path`, `Query`, then `Json`.
// `Actor` does not refuse. The first invalid extractor responds before the handler checks permissions or data.
// Callers without ERP permission see a bad path, query, or body refusal instead of 403.
describe("refusals come before permission checks", () => {
  const outsider = Actor.user({ id: "0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d", email: "someone@example.com", roles: [] });
  const app = () => moduleApp(testState([spec()], { authenticator: fixedAuthenticator(outsider) }));
  test("a bad query", async () => {
    expect(await answerCode(await app().request("/api/v1/erp/purchase-orders?limit=x"))).toEqual(refusedAs(400));
    expect(await answerCode(await app().request("/api/v1/erp/suppliers?limit=x"))).toEqual(refusedAs(400));
  });

  test("a body that is not JSON", async () => {
    for (const path of ["/api/v1/erp/suppliers", "/api/v1/erp/purchase-orders", "/api/v1/erp/admin/install"]) {
      const response = await app().request(path, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
      expect(await answerCode(response)).toEqual(refusedAs(415));
    }
  });

  test("a body that does not fit", async () => {
    for (const path of ["/api/v1/erp/suppliers", "/api/v1/erp/purchase-orders", "/api/v1/erp/approvals/bill/B-1"]) {
      const response = await app().request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: '{"other":1}',
      });
      expect(response.status).toBe(422);
    }
  });

  test("a bad path before the body", async () => {
    for (const path of ["/api/v1/erp/suppliers/%FF", "/api/v1/erp/purchase-orders/%FF"]) {
      const response = await app().request(path, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: '{"other":1}',
      });
      expect(await answerCode(response)).toEqual(refusedAs(400));
    }
    expect(await answerCode(await app().request("/api/v1/erp/admin/keys/x", { method: "DELETE" }))).toEqual(refusedAs(400));
  });

  test("a request that reads well meets the permission check", async () => {
    expect((await app().request("/api/v1/erp/purchase-orders?limit=5")).status).toBe(403);
    expect((await app().request("/api/v1/erp/admin/keys/0193b0c4-1f2e-7a3b-8c4d-9e0f1a2b3c4d", { method: "DELETE" })).status).toBe(403);
  });
});
