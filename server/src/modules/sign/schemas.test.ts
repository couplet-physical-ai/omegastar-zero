// Each Sign request schema is checked against its Rust struct as serde reads it.
// A missing or null `Option<T>` field becomes `None`.
// A missing `#[serde(default)]` field uses its default. It accepts null only when it is also an `Option`.
// Every other field is required, with serde's "missing field `x`".

// Stand-ins for other threads' modules this checkout lacks; it must load before the sign files.
import "./test-support.ts";

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Actor, deserializeJsonText, deserializeQuery, fromValue, SerdeError, settings } from "../../core/index.ts";
import { fixedAuthenticator, moduleApp, TempDb, testState } from "../../core/testing.ts";
import type { State } from "./engine.ts";

const { CertificateBodySchema, ReconfigureSchema, decodeSmtp } = await import("./admin.ts");
const { PagingSchema } = await import("./api.ts");
const { ListQuerySchema, RecipientsBodySchema, FieldsBodySchema, RemindBodySchema, SendBodySchema, UpdateBodySchema, VoidBodySchema } =
  await import("./documents.ts");
const { SmtpSchema, StateSchema, stateDefault, stateOf } = await import("./engine.ts");
const { FileQuerySchema, ShareBodySchema, SharedQuerySchema } = await import("./files.ts");
const { FieldInputSchema, RecipientInputSchema } = await import("./model.ts");
const { FilledSchema, LinkBodySchema, TemplateFileQuerySchema, TemplateUpdateSchema, ToggleBodySchema, UseBodySchema } =
  await import("./templates.ts");

// `openapi.ts` names and describes these schemas. Each case runs after the OpenAPI document is created.
// The tests show that documentation does not change serde behavior, including defaults, null Options and enum names.
const { openapi } = await import("./openapi.ts");
openapi();

type Schema = Parameters<typeof deserializeJsonText>[1];

/** A JSON body as axum's `Json` reads it (serde_json through serde_path_to_error). */
function ok(schema: Schema, value: unknown): unknown {
  return deserializeJsonText(JSON.stringify(value), schema, { paths: true });
}

/** True when the body `text` is refused (the wording of the refusal is not pinned). */
function refused(schema: Schema, text: string): boolean {
  try {
    deserializeJsonText(text, schema, { paths: true });
    return false;
  } catch {
    return true;
  }
}

/** True when `text` is refused and the refusal names `field`. */
function refusedAt(schema: Schema, text: string, field: string): boolean {
  try {
    deserializeJsonText(text, schema, { paths: true });
    return false;
  } catch (e) {
    return (e as Error).message.includes(field);
  }
}

/** A query string as axum's `Query` reads it (serde_urlencoded); `REFUSED` when it does not fit. */
const REFUSED = Symbol("refused");
function query(schema: Schema, text: string): unknown {
  try {
    return deserializeQuery(text, schema);
  } catch {
    return REFUSED;
  }
}

/** A stored setting as `settings::get` reads it (`serde_json::from_value`), or `REFUSED` when it refuses it. */
function stored(schema: Schema, value: unknown): unknown {
  try {
    return fromValue(schema, value);
  } catch (e) {
    if (e instanceof SerdeError) return REFUSED;
    throw e;
  }
}

describe("request schemas", () => {
  test("Option fields may be missing or null", () => {
    // core gives `None` as a missing key (`undefined`): an `Option` left out and one sent as `null` read the same.
    for (const value of [{}, { hook_url: null, public_url: null, smtp: null }]) {
      expect(ok(ReconfigureSchema, value)).toEqual({});
    }
    expect(ok(ReconfigureSchema, { smtp: { host: "" } })).toEqual({ smtp: { host: "" } });
    const update = {
      title: null,
      subject: null,
      message: null,
      signing_order: null,
      distribution: null,
      redirect_url: null,
      remind_every_days: null,
    };
    expect(ok(UpdateBodySchema, {})).toEqual({});
    expect(ok(UpdateBodySchema, update)).toEqual({});
    expect(ok(SendBodySchema, {})).toEqual({});
    expect(ok(SendBodySchema, { distribution: null, subject: null, message: null })).toEqual({});
    expect(ok(RemindBodySchema, {})).toEqual({});
    expect(ok(RemindBodySchema, { recipient_ids: null })).toEqual({});
    expect(ok(VoidBodySchema, {})).toEqual({});
    expect(ok(VoidBodySchema, { reason: null })).toEqual({});
    expect(ok(ShareBodySchema, {})).toEqual({});
    expect(ok(ShareBodySchema, { expires_in_days: null })).toEqual({});
    expect(ok(TemplateUpdateSchema, {})).toEqual({});
    expect(ok(TemplateUpdateSchema, { title: null, signing_order: null })).toEqual({});
    const recipient = { name: "A", email: "a@example.com", role: "signer" };
    expect(ok(RecipientInputSchema, recipient)).toEqual(recipient);
    expect(ok(RecipientInputSchema, { ...recipient, id: null, order: null })).toEqual(recipient);
    const use = { recipients: [] };
    expect(ok(UseBodySchema, use)).toEqual(use);
    expect(ok(UseBodySchema, { ...use, title: null, send: null, distribution: null })).toEqual(use);
  });

  test("serde(default) fields may be missing; only an Option one may be null", () => {
    const field = { type: "signature", page: 1, x: 1, y: 1, width: 1, height: 1 };
    const read = ok(FieldInputSchema, field);
    expect(read).toEqual({ ...field, page: 1n, options: [] });
    // `required: Option<bool>` with `#[serde(default)]`: null is None.
    expect((ok(FieldInputSchema, { ...field, required: null }) as { required: unknown }).required).toBeUndefined();
    // `options: Vec<String>` with `#[serde(default)]`: null is no sequence.
    const text = `{"type":"signature","page":1,"x":1,"y":1,"width":1,"height":1,"options":null}`;
    expect(refusedAt(FieldInputSchema, text, "options")).toBe(true);
    const smtp = { host: "h", port: 25, from_address: "a@example.com" };
    expect(ok(SmtpSchema, smtp)).toEqual({ ...smtp, secure: false });
    // `secure: bool` with `#[serde(default)]`: null is no bool.
    expect(refusedAt(SmtpSchema, `{"host":"h","port":25,"from_address":"a","secure":null}`, "secure")).toBe(true);
    expect((ok(SmtpSchema, { ...smtp, password: null }) as { password: unknown }).password).toBeUndefined();
    // `serde_json::from_value::<Smtp>` refuses it too.
    expect(() => decodeSmtp({ host: "h", port: 25, from_address: "a", secure: null })).toThrow();
  });

  test("every other field is required", () => {
    const field = { type: "signature", page: 1, x: 1, y: 1, width: 1, height: 1 };
    for (const key of Object.keys(field)) {
      const without = { ...field } as Record<string, unknown>;
      delete without[key];
      const text = JSON.stringify(without);
      expect(refusedAt(FieldInputSchema, text, key)).toBe(true);
    }
    expect(refusedAt(RecipientInputSchema, `{"email":"a@example.com","role":"signer"}`, "name")).toBe(true);
    expect(refusedAt(RecipientsBodySchema, "{}", "recipients")).toBe(true);
    expect(refusedAt(FieldsBodySchema, "{}", "fields")).toBe(true);
    expect(refusedAt(CertificateBodySchema, `{"passphrase":"p"}`, "p12_base64")).toBe(true);
    expect(refusedAt(FilledSchema, `{"id":"1","name":"A"}`, "email")).toBe(true);
    expect(refusedAt(UseBodySchema, "{}", "recipients")).toBe(true);
    expect(refusedAt(LinkBodySchema, "{}", "recipient_id")).toBe(true);
    expect(refusedAt(ToggleBodySchema, "{}", "enabled")).toBe(true);
    expect(refusedAt(SmtpSchema, `{"host":"h","port":25}`, "from_address")).toBe(true);
    expect(refused(ToggleBodySchema, `{"enabled":true,"on":1}`)).toBe(true);
    expect(refused(UseBodySchema, `{"recipients":[{"id":"1","name":"A","email":"a","role":"signer"}]}`)).toBe(true);
    expect(refused(UpdateBodySchema, `{"signing_order":"random"}`)).toBe(true);
    // An enum takes a string only: a number is refused too.
    expect(refused(UpdateBodySchema, `{"signing_order":1}`)).toBe(true);
    expect(refused(UpdateBodySchema, `{"signing_order":"parallel"}`)).toBe(false);
    expect(stored(StateSchema, { phase: "absent" })).toBe(REFUSED);
    expect(stateOf(fromValue(StateSchema, { phase: "absent", enabled: false }))).toEqual(stateDefault());
    expect(stateOf(fromValue(StateSchema, { ...stateDefault(), step: null }))).toEqual(stateDefault());
  });

  test("the stored engine state reads as serde_json::from_value::<State> did", () => {
    // Null and missing are both `None` for every `Option`.
    expect(stored(StateSchema, { phase: "installed", enabled: true, installed_at: null })).toEqual({
      phase: "installed",
      enabled: true,
    });
    // An unknown phase is serde's unknown variant; `enabled` must be a bool.
    expect(stored(StateSchema, { phase: "paused", enabled: true })).toBe(REFUSED);
    expect(stored(StateSchema, { phase: "absent", enabled: 1 })).toBe(REFUSED);
    // `Option<DateTime<Utc>>`: any offset reads back in UTC, every nanosecond kept.
    expect(
      (stored(StateSchema, { phase: "installed", enabled: true, installed_at: "2026-12-19T12:00:00.123456789+02:00" }) as {
        installed_at: string;
      }).installed_at,
    ).toBe("2026-12-19T10:00:00.123456789Z");
    expect(stored(StateSchema, { phase: "absent", enabled: false, installed_at: "yesterday" })).toBe(REFUSED);
  });

  test("query strings: every field is an Option", () => {
    expect(query(PagingSchema, "")).toEqual({});
    expect(query(ListQuerySchema, "")).toEqual({});
    expect(query(FileQuerySchema, "")).toEqual({});
    expect(query(SharedQuerySchema, "")).toEqual({});
    expect(query(TemplateFileQuerySchema, "")).toEqual({});
    // A `u32` from `limit=` is parsed by `u32::from_str`: empty, a bare sign and an overflow are refused.
    expect(query(PagingSchema, "limit=")).toBe(REFUSED);
    expect(query(PagingSchema, "limit=%2B")).toBe(REFUSED);
    expect(query(ListQuerySchema, "limit=4294967296")).toBe(REFUSED);
    expect(query(PagingSchema, "limit=%2B7")).toEqual({ limit: 7 });
    expect(query(ListQuerySchema, "status=done")).toBe(REFUSED);
    expect(query(FileQuerySchema, "encoding=zip")).toBe(REFUSED);
  });
});

/** An axum path rejection: status 400 and code `bad_request` (its text is axum's and is not pinned). */
const rejectedCode = async (res: Response) => [res.status, ((await res.json()) as { error: { code: string } }).error.code];

const json = (method: string, text: string): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: text,
});

describe("request schemas over HTTP", () => {
  // `Reconfigure.smtp` is an `Option<Value>`: v0.3.0's first port refused `{}` with 422 "missing field `smtp`".
  test("reconfigure takes an empty body", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;
    const { spec } = await import("./index.ts");
    const state = testState([spec()], { authenticator: fixedAuthenticator(Actor.localRoot()) });
    await state.attachDb(await temp.connect());
    try {
      const installed: State = { ...stateDefault(), phase: "installed", enabled: false };
      await settings.set(state.db().sql, "sign.engine", installed);
      const app = moduleApp(state);
      const post = (body: string) =>
        app.request("/api/v1/sign/admin/reconfigure", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
      const empty = await post("{}");
      expect(empty.status).toBe(200);
      expect(((await empty.json()) as { phase: string }).phase).toBe("installed");
      expect((await post(`{"hook_url":null,"public_url":null,"smtp":null}`)).status).toBe(200);
      const unknown = await post(`{"smtp_server":{}}`);
      expect(unknown.status).toBe(422);
    } finally {
      await state.db().close();
      await temp.drop();
    }
  });

  test("a repeated query key is refused as serde refuses a duplicate field", async () => {
    const { spec } = await import("./index.ts");
    const actor = Actor.user({ id: "0190b7a2-6c4e-7a00-8000-0000000000a1", email: "a@example.com", roles: ["sign:read"] });
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(actor) }));
    for (const [uri, key] of [
      ["/api/v1/sign/documents?limit=1&limit=2", "limit"],
      ["/api/v1/sign/templates?q=a&q=b", "q"],
    ] as const) {
      const answer = await app.request(uri);
      expect(answer.status).toBe(400);
      expect([key, ((await answer.json()) as { error: { code: string } }).error.code]).toEqual([key, "bad_request"]);
    }
  });

  test("path parameters are refused as axum's Path refuses them, per Rust type", async () => {
    const { spec } = await import("./index.ts");
    const app = moduleApp(testState([spec()], { authenticator: fixedAuthenticator(Actor.anonymous()) }));
    // `Path<String>`: only bytes that are no UTF-8 are refused, before the actor is checked.
    for (const [method, uri, key] of [
      ["GET", "/api/v1/sign/documents/%FF", "id"],
      ["POST", "/api/v1/sign/documents/%FF/send", "id"],
      ["GET", "/api/v1/sign/documents/%FF/file", "id"],
      ["PATCH", "/api/v1/sign/templates/%C3%28", "id"],
      ["GET", "/api/v1/sign/shared/%FF", "token"],
    ] as const) {
      const answer = await app.request(uri, { method });
      expect([uri, key, ...(await rejectedCode(answer))]).toEqual([uri, key, 400, "bad_request"]);
    }
    // The handler reads a document id as `Path<String>`, then parses it as a number after checking the actor.
    // A non-numeric id is not a path rejection. It gets the same answer as a numeric id.
    for (const uri of ["/api/v1/sign/documents/abc", "/api/v1/sign/documents/1", "/api/v1/sign/templates/abc"]) {
      const answer = await app.request(uri);
      expect([uri, answer.status]).toEqual([uri, 401]);
    }
    // `Path<Uuid>` (shares/{share_id}).
    const share = await app.request("/api/v1/sign/shares/not-a-uuid", { method: "DELETE" });
    expect(await rejectedCode(share)).toEqual([400, "bad_request"]);
  });

  test("extractors answer in argument order before the permission check, as axum runs them", async () => {
    const { spec } = await import("./index.ts");
    const nobody = Actor.user({ id: "0190b7a2-6c4e-7a00-8000-0000000000a2", email: "n@example.com", roles: [] });
    const as = (actor: Actor) => moduleApp(testState([spec()], { authenticator: fixedAuthenticator(actor) }));
    const answer = async (actor: Actor, uri: string, init: RequestInit = {}) => {
      const res = await as(actor).request(uri, init);
      return [res.status, ((await res.json()) as { error: { code: string } }).error.code] as const;
    };
    // The gate is there: well-formed requests without sign:read / sign:write are refused.
    expect((await answer(nobody, "/api/v1/sign/documents"))[0]).toBe(403);
    expect((await answer(nobody, "/api/v1/sign/documents/1", json("PATCH", "{}")))[0]).toBe(403);
    // (Actor, Query): a bad query is 400 before the 403 / 401.
    for (const actor of [nobody, Actor.anonymous()]) {
      const [code] = await answer(actor, "/api/v1/sign/documents?limit=abc");
      expect(code).toBe(400);
      expect((await answer(actor, "/api/v1/sign/templates?limit=-1"))[0]).toBe(400);
    }
    // (Actor, Path, Query): the path before the query.
    expect(await answer(nobody, "/api/v1/sign/documents/%FF/file?download=1&download=2")).toEqual([400, "bad_request"]);
    // (Actor, Path, Json): a body that does not fit is 4xx before the 403, and the path before the body.
    const [code] = await answer(nobody, "/api/v1/sign/documents/1", json("PATCH", `{"colour":1}`));
    expect(code).toBe(422);
    expect((await answer(nobody, "/api/v1/sign/documents/1/shares", json("POST", "{")))[0]).toBe(400);
    expect((await answer(nobody, "/api/v1/sign/documents/1/void", { method: "POST", body: "{}" }))[0]).toBe(415);
    expect(await answer(nobody, "/api/v1/sign/templates/%FF/use", json("POST", "{"))).toEqual([400, "bad_request"]);
    // (Actor, Path<Uuid>): a bad share id before the 401.
    expect((await answer(Actor.anonymous(), "/api/v1/sign/shares/x", { method: "DELETE" }))[0]).toBe(400);
    // (Actor, Multipart): a body that is no multipart form is 400 before the 403.
    const [upload] = await answer(nobody, "/api/v1/sign/documents", json("POST", "{}"));
    expect(upload).toBe(400);
  });

  test("no Sign route reads its query past core", () => {
    for (const name of readdirSync(import.meta.dir)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = readFileSync(join(import.meta.dir, name), "utf8");
      expect([name, /\.req\.(query|queries)\(/u.test(text)]).toEqual([name, false]);
    }
  });
});
