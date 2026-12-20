// Sign reads numbers from engine answers, webhooks, stored settings and request bodies as serde did.
// Core keeps whole `f64` values such as `1.0` as `F64`.
// A whole `f64` is not an integer for `as_i64`, `as_u64`, `u16`, `u32` or `i64` fields.
// It is a number for `as_f64` and `f64` fields. Integers beyond 2^53 retain every digit, as Rust `i64` and `u64` did.
// Answers also retain every field Rust serialized, including `null`.

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import { PERSON, personApp } from "./test-support.ts";

import { describe, expect, test } from "bun:test";

import { deserializeJsonText, f64, HttpClient, jsonText, OmzError, parseJson, settings } from "../../core/index.ts";
import type { FieldInput } from "./model.ts";

const { counts, engineFields } = await import("./documents.ts");
const { handle } = await import("./hooks.ts");
const { FieldInputSchema, RecipientInputSchema } = await import("./model.ts");
const { UpdateBodySchema } = await import("./documents.ts");
const { ShareBodySchema, expiryDays } = await import("./files.ts");
const { decodeSmtp } = await import("./admin.ts");
const { hasSmtp, loadSmtp, SMTP_SETTING } = await import("./engine.ts");
const { Caller } = await import("./api.ts");
const { Documenso } = await import("./documenso.ts");
const { asF64, asI64, asU64, int } = await import("./value.ts");
const { openapi } = await import("./openapi.ts");

const BIG = "9007199254740993"; // 2^53 + 1: no JavaScript number holds it.
const U64_MAX = "18446744073709551615";

// A fake engine

interface Seen {
  method: string;
  path: string;
  query: URLSearchParams;
  body: string;
}

/** An engine answering `answer(request)` as JSON text, recording each call. */
function fakeEngine(answer: (seen: Seen) => string) {
  const calls: Seen[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const seen = { method: request.method, path: url.pathname, query: url.searchParams, body: await request.text() };
      calls.push(seen);
      return new Response(answer(seen), { headers: { "content-type": "application/json" } });
    },
  });
  return { server, calls, addr: `127.0.0.1:${server.port}`, base: `http://127.0.0.1:${server.port}` };
}

// Every field Rust serialized

type Schema = Record<string, unknown>;
const SCHEMAS = (openapi() as unknown as { components: { schemas: Record<string, Schema> } }).components.schemas;

function resolve(schema: Schema): Schema {
  const ref = schema["$ref"];
  if (typeof ref === "string") return resolve(SCHEMAS[ref.replace("#/components/schemas/", "")] as Schema);
  return schema;
}

/** No Sign type skips a field when serializing: each property of the schema is in `value`, `null` or not. */
function everyField(value: unknown, schema: Schema, at: string): string[] {
  const shape = resolve(schema);
  if (value === null) return [];
  const variants = (shape["oneOf"] ?? shape["anyOf"]) as Schema[] | undefined;
  if (variants !== undefined) {
    const fits = variants.map((v) => everyField(value, v, at));
    return fits.some((missing) => missing.length === 0) ? [] : (fits[0] ?? []);
  }
  const missing: string[] = [];
  const properties = shape["properties"] as Record<string, Schema> | undefined;
  if (properties !== undefined && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, inner] of Object.entries(properties)) {
      const found = (value as Record<string, unknown>)[key];
      if (found === undefined) missing.push(`${at}.${key}`);
      else missing.push(...everyField(found, inner, `${at}.${key}`));
    }
  }
  const items = shape["items"] as Schema | undefined;
  if (items !== undefined && Array.isArray(value)) {
    value.forEach((item, index) => missing.push(...everyField(item, items, `${at}[${index}]`)));
  }
  return missing;
}

function checkShape(value: unknown, name: string): void {
  expect(everyField(value, { $ref: `#/components/schemas/${name}` }, name)).toEqual([]);
}

// The engine's documents

/** An engine document whose numbers are all whole floats or past 2^53. */
function bigDocument(status: string): string {
  return `{
    "id": 7, "title": "NDA", "status": "${status}", "source": "DOCUMENT", "templateId": null,
    "createdAt": "2026-12-16T10:00:00.000Z", "updatedAt": "2026-12-16T11:00:00.000Z", "completedAt": null,
    "documentMeta": {"signingOrder": "PARALLEL", "distributionMethod": "NONE", "subject": null, "message": null},
    "user": {"id": 3, "name": "Ada", "email": "ada@example.com"},
    "recipients": [
      {"id": ${BIG}, "name": "Bob", "email": "bob@example.net", "role": "SIGNER", "signingOrder": 1.0,
       "signingStatus": "NOT_SIGNED", "readStatus": "NOT_OPENED", "token": "tok-bob"},
      {"id": 5, "name": "Cy", "email": "cy@example.net", "role": "SIGNER", "signingOrder": ${BIG},
       "signingStatus": "NOT_SIGNED", "readStatus": "NOT_OPENED", "token": "tok-cy"}
    ],
    "fields": [
      {"id": 1.0, "recipientId": ${BIG}, "type": "SIGNATURE", "page": 2.0, "positionX": 1.0, "positionY": ${BIG},
       "width": "30", "height": 6, "inserted": false, "fieldMeta": {"type": "signature", "required": true}},
      {"id": ${BIG}, "recipientId": 5, "type": "SIGNATURE", "page": ${BIG}, "positionX": 10.5, "positionY": 20,
       "width": 30.0, "height": 6, "inserted": false, "fieldMeta": {"type": "signature", "required": true}}
    ]
  }`;
}

describe("numbers from the engine", () => {
  test("serde's accessors on whole floats and big integers", () => {
    const value = parseJson(`{"one":1.0,"big":${BIG},"max":${U64_MAX},"neg":-${BIG},"half":0.5}`) as Record<
      string,
      unknown
    >;
    expect(asI64(value["one"])).toBeUndefined();
    expect(asU64(value["one"])).toBeUndefined();
    expect(asF64(value["one"])).toBe(1);
    expect(asI64(value["big"])).toBe(BigInt(BIG));
    expect(asU64(value["max"])).toBe(BigInt(U64_MAX));
    expect(asI64(value["max"])).toBeUndefined();
    expect(asU64(value["neg"])).toBeUndefined();
    expect(asI64(value["neg"])).toBe(-BigInt(BIG));
    expect(asF64(value["big"])).toBe(9007199254740992);
    expect(int(5n)).toBe(5);
  });

  test("counts: a whole float is no count, a big one keeps its digits", async () => {
    const engine = fakeEngine((seen) => {
      switch (seen.query.get("status")) {
        case "DRAFT":
          return `{"count":1.0}`;
        case "PENDING":
          return `{"count":${U64_MAX}}`;
        default:
          return `{"count":2}`;
      }
    });
    try {
      const who = new Caller({
        person: PERSON,
        account: {} as never,
        engine: new Documenso(new HttpClient({}), engine.base, "tok"),
        publicUrl: null,
      });
      const found = await counts(who);
      expect(found["draft"]).toBe(0);
      expect(found["pending"]).toBe(BigInt(U64_MAX));
      expect(found["completed"]).toBe(2);
    } finally {
      engine.server.stop(true);
    }
  });

  test("routes read the engine's numbers as serde did", async () => {
    let totalPages = "1.0";
    const engine = fakeEngine((seen) => {
      if (seen.path === "/api/v2/document" && seen.query.get("perPage") === "1") {
        return seen.query.get("status") === "DRAFT" ? `{"count":3.0}` : `{"count":${BIG}}`;
      }
      if (seen.path === "/api/v2/document" || seen.path === "/api/v2/template") {
        return `{"data":[${bigDocument("DRAFT")}],"totalPages":${totalPages}}`;
      }
      if (seen.path === "/api/v2/document/7") return bigDocument("DRAFT");
      return "{}";
    });
    const signed = await personApp(engine.addr);
    try {
      if (signed === null) return;
      const { app } = signed;

      // `totalPages` 3.0 is no `u64`: the list reads as one page, as `unwrap_or(1)` did.
      totalPages = "3.0";
      let list = await app.request("/api/v1/sign/documents");
      expect(list.status).toBe(200);
      let body = (await list.json()) as { next_cursor: string | null; items: unknown[] };
      expect(body.next_cursor).toBeNull();
      checkShape(body, "Items_DocumentSummary");
      totalPages = U64_MAX;
      list = await app.request("/api/v1/sign/documents");
      expect(((await list.json()) as { next_cursor: string | null }).next_cursor).toBe("2");
      totalPages = "3.0";
      list = await app.request("/api/v1/sign/templates");
      expect(list.status).toBe(200);
      body = (await list.json()) as { next_cursor: string | null; items: unknown[] };
      expect(body.next_cursor).toBeNull();
      checkShape(body, "Items_TemplateSummary");
      totalPages = "3";
      list = await app.request("/api/v1/sign/templates");
      expect(((await list.json()) as { next_cursor: string | null }).next_cursor).toBe("2");

      // The info counts: `3.0` is none, `2^53 + 1` stays whole.
      const info = await app.request("/api/v1/sign/info");
      expect(info.status).toBe(200);
      const infoText = await info.text();
      expect(infoText).toContain(`"draft":0`);
      expect(infoText).toContain(`"pending":${BIG}`);
      checkShape(parseJson(infoText), "Info");

      // A whole document: ids and orders keep their digits, `1.0` is no order or page, positions are `f64`s.
      const got = await app.request("/api/v1/sign/documents/7");
      expect(got.status).toBe(200);
      const text = await got.text();
      const doc = parseJson(text) as {
        recipients: { id: string; order: unknown }[];
        fields: { id: string; recipient_id: string; page: unknown; x: unknown; y: unknown; width: unknown }[];
      };
      checkShape(doc, "Document");
      // Bob's `signingOrder` 1.0 is no `i64`: he has no order and sorts after Cy's 2^53 + 1.
      expect(doc.recipients.map((r) => r.id)).toEqual(["5", BIG]);
      expect(text).toContain(`"id":"5","name":"Cy","email":"cy@example.net","role":"signer","order":${BIG}`);
      expect(text).toContain(`"id":"${BIG}","name":"Bob","email":"bob@example.net","role":"signer","order":null`);
      expect(doc.fields.map((f) => f.id)).toEqual(["1.0", BIG]);
      expect(doc.fields[0]?.recipient_id).toBe(BIG);
      expect(text).toContain(`"page":1,"x":1.0,"y":9007199254740992.0,"width":30.0,"height":6.0`);
      expect(text).toContain(`"page":${BIG},"x":10.5,"y":20.0,"width":30.0,"height":6.0`);

      // Setting the fields deletes the old ones by `as_i64` id (`1.0` is none) and names the recipient exactly.
      engine.calls.length = 0;
      const put = await app.request("/api/v1/sign/documents/7/fields", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: `{"fields":[{"recipient_id":"${BIG}","type":"signature","page":1,"x":10,"y":10.0,"width":20,"height":5}]}`,
      });
      expect(put.status).toBe(200);
      const writes = engine.calls.filter((call) => call.method === "POST").map((call) => [call.path, call.body]);
      expect(writes).toEqual([
        ["/api/v2/document/field/delete", `{"fieldId":${BIG}}`],
        [
          "/api/v2/document/field/create-many",
          `{"documentId":7,"fields":[{"fieldMeta":{"required":true,"type":"signature"},"height":5.0,"pageNumber":1,` +
            `"pageX":10.0,"pageY":10.0,"recipientId":${BIG},"type":"SIGNATURE","width":20.0}]}`,
        ],
      ]);
    } finally {
      engine.server.stop(true);
      await signed?.close();
    }
  });

  test("engine fields name a recipient by its exact id", () => {
    const recipients = [parseJson(`{"id":${BIG},"email":"bob@example.net","role":"SIGNER"}`)];
    const input: FieldInput = {
      id: null,
      recipient_id: BIG,
      recipient_email: null,
      type: "signature",
      page: 1n,
      x: 1,
      y: 1,
      width: 1,
      height: 1,
      required: null,
      label: null,
      placeholder: null,
      options: [],
    };
    const [field] = engineFields(recipients, [input]);
    expect((field as { recipientId: unknown }).recipientId).toBe(BigInt(BIG));
    // A recipient whose id is `1.0` resolves to no `i64`, so to 0 as `unwrap_or_default` did.
    const [other] = engineFields([parseJson(`{"id":1.0,"email":"bob@example.net","role":"SIGNER"}`)], [
      { ...input, recipient_id: null, recipient_email: "bob@example.net" },
    ]);
    expect((other as { recipientId: unknown }).recipientId).toBe(0);
  });
});

const recipient = (id: string) =>
  `{"id":${id},"name":"Bob","email":"b@example.net","role":"SIGNER","readStatus":"NOT_OPENED","signingStatus":"NOT_SIGNED"}`;

describe("numbers in webhooks", () => {
  test("a webhook's ids keep their digits, and a whole float is no id", async () => {
    const signed = await personApp("127.0.0.1:9");
    if (signed === null) return;
    try {
      const sql = signed.state.db().sql;
      await handle(
        signed.state,
        "DOCUMENT_SENT",
        parseJson(`{"id":${BIG},"teamId":1,"status":"PENDING","title":"NDA","recipients":[${recipient("1.0")},${recipient(U64_MAX)},${recipient("9007199254740995")}]}`),
        null,
      );
      // The `u64` beyond i64 is no `i64` either: 0, as `unwrap_or_default` did.
      const rows = await sql.unsafe(
        "SELECT document_id::text AS d, recipient_id::text AS r FROM omz.sign_seen ORDER BY recipient_id",
      );
      expect(rows.map((row) => [row["d"], row["r"]])).toEqual([
        [BIG, "0"],
        [BIG, "9007199254740995"],
      ]);
      // A team id of `1.0` is no `i64`: team 0, which nobody owns, so nothing is recorded.
      await handle(signed.state, "DOCUMENT_SENT", parseJson(`{"id":8,"teamId":1.0,"recipients":[${recipient("2")}]}`), null);
      const after = await sql.unsafe("SELECT count(*)::int AS n FROM omz.sign_seen WHERE document_id = 8");
      expect(after[0]?.["n"]).toBe(0);
    } finally {
      await signed.close();
    }
  });
});

const server = (port: string) =>
  parseJson(`{"from_address":"a@example.com","from_name":null,"host":"mail.example.com","port":${port},"secure":false,"username":null}`);

describe("numbers in settings", () => {
  test("a stored SMTP port of 587.0 is no u16, as serde refused it", async () => {
    const signed = await personApp("127.0.0.1:9");
    if (signed === null) return;
    try {
      const sql = signed.state.db().sql;
      await settings.set(sql, SMTP_SETTING, server("587"));
      expect((await loadSmtp(signed.state))?.port).toBe(587);
      await settings.set(sql, SMTP_SETTING, server("587.0"));
      let failure: unknown = null;
      try {
        await hasSmtp(signed.state);
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(OmzError);
      expect((failure as OmzError).status()).toBe(500);
      // The info route fails with it, as Rust's `has_smtp` did.
      expect((await signed.app.request("/api/v1/sign/info")).status).toBe(500);
    } finally {
      await signed.close();
    }
  });
});

/** The parsed value of `value`'s JSON against `schema`, or `error: true` when it is refused (wording not pinned). */
function read(schema: Parameters<typeof deserializeJsonText>[1], value: unknown) {
  try {
    return { ok: deserializeJsonText(jsonText(value), schema, { paths: true }) as unknown };
  } catch (error) {
    return { error: (error as Error).message.length > 0 };
  }
}

describe("numbers in request bodies", () => {
  const field = { type: "signature", page: 1, x: 1, y: 1, width: 1, height: 1 };

  test("f64 fields take any number, integer fields no float", () => {
    expect((read(FieldInputSchema, { ...field, x: f64(1), width: JSON.rawJSON(BIG) }).ok as FieldInput).x).toBe(1);
    expect((read(FieldInputSchema, { ...field, width: JSON.rawJSON(BIG) }).ok as FieldInput).width).toBe(9007199254740992);
    expect(read(FieldInputSchema, { ...field, page: f64(1) }).error).toBe(true);
    expect(read(FieldInputSchema, { ...field, page: 1.5 }).error).toBe(true);
    expect((read(FieldInputSchema, { ...field, page: JSON.rawJSON(BIG) }).ok as FieldInput).page).toBe(BigInt(BIG));
    expect(read(FieldInputSchema, { ...field, page: JSON.rawJSON("9223372036854775808") }).error).toBe(true);
    expect(read(FieldInputSchema, { ...field, x: "1" }).error).toBe(true);
    expect(read(FieldInputSchema, { ...field, page: null }).error).toBe(true);
    expect(read(RecipientInputSchema, { name: "A", email: "a@example.com", role: "signer", order: f64(2) }).error).toBe(true);
    expect(read(UpdateBodySchema, { remind_every_days: f64(7) }).error).toBe(true);
    expect(read(UpdateBodySchema, { remind_every_days: -1 }).error).toBe(true);
    expect(read(UpdateBodySchema, { remind_every_days: 4294967296 }).error).toBe(true);
    expect((read(UpdateBodySchema, { remind_every_days: 7 }).ok as { remind_every_days: unknown }).remind_every_days).toBe(7);
  });

  test("a share's days read as any i64 and are then checked", () => {
    const huge = read(ShareBodySchema, { expires_in_days: JSON.rawJSON(BIG) }).ok as { expires_in_days: bigint };
    expect(huge.expires_in_days).toBe(BigInt(BIG));
    expect(() => expiryDays(huge.expires_in_days)).toThrow("expires_in_days: is 1 to 90");
    const max = read(ShareBodySchema, { expires_in_days: JSON.rawJSON("1152921504606846976") }).ok as {
      expires_in_days: unknown;
    };
    expect(max.expires_in_days).toBe(1152921504606846976n);
    expect(read(ShareBodySchema, { expires_in_days: f64(7) }).error).toBe(true);
    expect(expiryDays(30)).toBe(30);
  });

  test("an SMTP port of 587.0 is no u16", () => {
    const smtp = { host: "h", from_address: "a@example.com" };
    expect(() => decodeSmtp({ ...smtp, port: f64(587) })).toThrow();
    expect(() => decodeSmtp({ ...smtp, port: JSON.rawJSON(BIG) })).toThrow();
    expect(decodeSmtp({ ...smtp, port: 587 }).port).toBe(587);
  });
});
