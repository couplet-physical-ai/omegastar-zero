/**
 * Error precedence = the Rust handler's argument order.
 * axum runs the extractors in argument order: Caller, Path, Query, then the body extractor.
 * It answers the first rejection. Only then does the handler body check permissions, look things up and validate.
 * These cases send requests that trip two errors at once on every docs route.
 * Each expects the error the Rust order gives.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { Actor, newId } from "../../core/index.ts";
import { ANA, BO, CHEN, GONE, type Json, RW, TestDb, user } from "./m3/search/fixture.ts";

/**
 * Status, error code, and optionally the message.
 * A string is docs' or core's own exact text.
 * A RegExp is a parameter name that the rejection must mention, since the rest of that text follows the library.
 */
type Want = readonly [number, string, (string | RegExp)?];

interface Req {
  actor: Actor;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

const ANON = Actor.anonymous();
/** An active person without any docs permission. */
const NONE = user(CHEN, []);
/** An inactive person: no principals. */
const INACTIVE = user(GONE, RW);
/** docs:read only: every write is refused. */
const READER = user(BO, ["docs:read"]);
/** docs:read and docs:write, not a server admin. */
const WRITER = user(ANA, RW);

const VERIFIED: Want = [403, "docs_verified_required", "docs need a signed-in, active person"];
const NO_READ: Want = [403, "forbidden", "missing permission docs:read"];
const NO_WRITE: Want = [403, "forbidden", "missing permission docs:write"];
const NO_ADMIN: Want = [403, "forbidden", "missing permission admin"];
const BAD_ID: Want = [400, "bad_request", /\bid\b/];
const BAD_BLOB: Want = [400, "bad_request", /\bblob_id\b/];
const BAD_N: Want = [400, "bad_request"];
const BAD_KEY: Want = [400, "bad_request", /\bkey\b/];
const BAD_NAME: Want = [400, "bad_request", /\bname\b/];
const QUERY: Want = [400, "bad_request"];
const NOT_JSON: Want = [415, "unsupported_media_type"];
const SYNTAX: Want = [400, "bad_request"];
const DATA: Want = [422, "invalid_body"];
const TOO_LARGE: Want = [413, "body_too_large"];
const BOUNDARY: Want = [400, "bad_request"];

/** A valid id nothing carries: lookups behind it would be 404, so a 404 means the checks ran. */
const ID = newId();
/** A path segment that is not UTF-8 once percent-decoded. */
const NOT_UTF8 = "%FF";

const JSON_TYPE = { "content-type": "application/json" };
const TEXT_TYPE = { "content-type": "text/plain" };

let db: TestDb | null = null;

beforeAll(async () => {
  db = await TestDb.create();
});

afterAll(async () => {
  await db?.close();
});

async function send(r: Req): Promise<[number, Json]> {
  if (db === null) throw new Error("no test database");
  const init: RequestInit = { method: r.method, headers: r.headers ?? {} };
  if (r.body !== undefined) init.body = r.body;
  return db.call(r.actor, new Request(`http://localhost/api/v1/docs${r.path}`, init));
}

/** Sends every case and checks status, code and message; collects all mismatches before failing. */
async function check(cases: readonly (readonly [string, Req, Want])[]): Promise<void> {
  if (db === null) {
    console.warn("skipped: OMZ_TEST_DATABASE_URL is not set");
    return;
  }
  const wrong: string[] = [];
  for (const [name, req, [status, code, message]] of cases) {
    const [got, body] = await send(req);
    const error = body?.error ?? {};
    let ok = got === status && error.code === code;
    if (ok && message !== undefined) {
      ok =
        message instanceof RegExp
          ? typeof error.message === "string" && message.test(error.message)
          : error.message === message;
    }
    if (!ok) wrong.push(`${name}: want ${status} ${code} ${String(message ?? "")}, got ${got} ${JSON.stringify(body)}`);
  }
  expect(wrong).toEqual([]);
}

function get(actor: Actor, path: string, headers?: Record<string, string>): Req {
  return headers === undefined ? { actor, method: "GET", path } : { actor, method: "GET", path, headers };
}

function bare(actor: Actor, method: string, path: string): Req {
  return { actor, method, path };
}

function withBody(actor: Actor, method: string, path: string, headers: Record<string, string>, body: string): Req {
  return { actor, method, path, headers, body };
}

/**
 * The cases of a `(Caller, Path<Uuid> as `{ID}`, Query)` read route: Caller before Path, Path before Query, both
 * before `caller.read()`.
 */
function readPathQuery(route: (id: string) => string, badQuery: string): [string, Req, Want][] {
  return [
    ["signed out + bad path", get(ANON, route("x") + badQuery), VERIFIED],
    ["inactive + bad path", get(INACTIVE, route("x") + badQuery), VERIFIED],
    ["no read + bad path + bad query", get(NONE, route("x") + badQuery), BAD_ID],
    ["no read + bad query", get(NONE, route(ID) + badQuery), QUERY],
  ];
}

/** `(Caller, Path<Uuid>)` routes: Caller, then Path, then the permission check (`perm`). */
function pathOnly(method: string, route: (id: string) => string, actor: Actor): [string, Req, Want][] {
  return [
    ["signed out + bad path", bare(ANON, method, route("x")), VERIFIED],
    ["no permission + bad path", bare(actor, method, route("x")), BAD_ID],
  ];
}

/** `(Caller, Path<String> key)` routes: an undecodable key is the Path's 400, after the Caller. */
function keyOnly(method: string, route: (key: string) => string, actor: Actor): [string, Req, Want][] {
  return [
    ["signed out + bad key", bare(ANON, method, route(NOT_UTF8)), VERIFIED],
    ["no permission + bad key", bare(actor, method, route(NOT_UTF8)), BAD_KEY],
  ];
}

/** `(Caller, Query)` routes. */
function queryOnly(path: string): [string, Req, Want][] {
  return [
    ["signed out + bad query", get(ANON, path), VERIFIED],
    ["no read + bad query", get(NONE, path), QUERY],
  ];
}

/**
 * `(Caller, Path<Uuid>, Json)` write routes: Caller, Path, then the body with 415, 400 or 422.
 * All of them come before `caller.write()`.
 */
function pathJson(method: string, route: (id: string) => string, actor: Actor = READER): [string, Req, Want][] {
  return [
    ["signed out + bad path + bad body", withBody(ANON, method, route("x"), TEXT_TYPE, "{"), VERIFIED],
    ["no permission + bad path + bad body", withBody(actor, method, route("x"), TEXT_TYPE, "{"), BAD_ID],
    ["no permission + not JSON", withBody(actor, method, route(ID), TEXT_TYPE, "{}"), NOT_JSON],
    ["no permission + no content type", bare(actor, method, route(ID)), NOT_JSON],
    ["no permission + broken JSON", withBody(actor, method, route(ID), JSON_TYPE, "{"), SYNTAX],
    ["no permission + wrong JSON", withBody(actor, method, route(ID), JSON_TYPE, '"x"'), DATA],
  ];
}

/** `(Caller, Path<String> key, Json)` write routes. */
function keyJson(method: string, route: (key: string) => string): [string, Req, Want][] {
  return [
    ["signed out + bad key + bad body", withBody(ANON, method, route(NOT_UTF8), TEXT_TYPE, "{"), VERIFIED],
    ["no write + bad key + bad body", withBody(READER, method, route(NOT_UTF8), TEXT_TYPE, "{"), BAD_KEY],
    ["no write + not JSON", withBody(READER, method, route("eng"), TEXT_TYPE, "{}"), NOT_JSON],
    ["no write + broken JSON", withBody(READER, method, route("eng"), JSON_TYPE, "{"), SYNTAX],
    ["no write + wrong JSON", withBody(READER, method, route("eng"), JSON_TYPE, '"x"'), DATA],
  ];
}

/** `(Caller, Json)` routes; `actor` lacks the permission the handler checks first. */
function jsonOnly(method: string, path: string, actor: Actor): [string, Req, Want][] {
  return [
    ["signed out + bad body", withBody(ANON, method, path, TEXT_TYPE, "{"), VERIFIED],
    ["no permission + not JSON", withBody(actor, method, path, TEXT_TYPE, "{}"), NOT_JSON],
    ["no permission + broken JSON", withBody(actor, method, path, JSON_TYPE, "{"), SYNTAX],
    ["no permission + wrong JSON", withBody(actor, method, path, JSON_TYPE, '"x"'), DATA],
  ];
}

/** `(Caller, Path<Uuid>, Option<Json>)`: no Content-Type is no body; any Content-Type is read as `Json`. */
function pathOptionalJson(route: (id: string) => string): [string, Req, Want][] {
  return [
    ["signed out + bad path", bare(ANON, "POST", route("x")), VERIFIED],
    ["no write + bad path + bad body", withBody(READER, "POST", route("x"), TEXT_TYPE, "{"), BAD_ID],
    ["no write + no body", bare(READER, "POST", route(ID)), NO_WRITE],
    ["no write + not JSON", withBody(READER, "POST", route(ID), TEXT_TYPE, "{}"), NOT_JSON],
    ["no write + broken JSON", withBody(READER, "POST", route(ID), JSON_TYPE, "{"), SYNTAX],
    ["no write + wrong JSON", withBody(READER, "POST", route(ID), JSON_TYPE, '"x"'), DATA],
  ];
}

/** `(Caller, Path<(Uuid, i32)>, …)` version routes: the tuple fails on its first bad element. */
function versionPath(method: string, route: (id: string, n: string) => string, actor: Actor): [string, Req, Want][] {
  return [
    ["signed out + bad path", bare(ANON, method, route("x", "y")), VERIFIED],
    ["no permission + bad id + bad n", bare(actor, method, route("x", "y")), BAD_ID],
    ["no permission + bad n", bare(actor, method, route(ID, "y")), BAD_N],
  ];
}

/** A `multipart/form-data` body with one small file part. */
function form(boundary: string): string {
  return (
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n` +
    `Content-Type: text/plain\r\n\r\nhello\r\n--${boundary}--\r\n`
  );
}

describe("error precedence follows the Rust extractor order", () => {
  test("stars", async () => {
    await check([
      ...pathOnly("PUT", (id) => `/pages/${id}/star`, NONE),
      ...pathOnly("DELETE", (id) => `/pages/${id}/star`, NONE),
      ...keyOnly("PUT", (key) => `/spaces/${key}/star`, NONE),
      ...keyOnly("DELETE", (key) => `/spaces/${key}/star`, NONE),
      ...queryOnly("/starred?limit=abc"),
    ]);
  });

  test("page reads", async () => {
    await check([
      ...readPathQuery((id) => `/pages/${id}/children`, "?limit=abc"),
      ...pathOnly("GET", (id) => `/pages/${id}/ancestors`, NONE),
      ...readPathQuery((id) => `/pages/${id}/descendants`, "?depth=abc"),
    ]);
  });

  test("health", async () => {
    await check([
      ["signed out", get(ANON, "/admin/health"), VERIFIED],
      ["no docs admin", get(READER, "/admin/health"), [403, "docs_admin_required", "the Docs health counters need docs:admin"]],
    ]);
  });

  test("export", async () => {
    await check(readPathQuery((id) => `/pages/${id}/export`, "?children=maybe"));
  });

  test("attachments", async () => {
    const b = "XyZ";
    const multipart = { "content-type": `multipart/form-data; boundary=${b}` };
    await check([
      ...readPathQuery((id) => `/pages/${id}/attachments`, "?limit=abc"),
      ["upload: signed out + bad path", withBody(ANON, "POST", "/pages/x/attachments", TEXT_TYPE, "x"), VERIFIED],
      ["upload: no write + bad path + no boundary", withBody(READER, "POST", "/pages/x/attachments", TEXT_TYPE, "x"), BAD_ID],
      ["upload: no write + no boundary", withBody(READER, "POST", `/pages/${ID}/attachments`, TEXT_TYPE, "x"), BOUNDARY],
      // The form's fields are read in the handler body, after the write check and the page lookup.
      ["upload: no write + broken form", withBody(READER, "POST", `/pages/${ID}/attachments`, multipart, "garbage"), NO_WRITE],
      ["upload: unknown page + broken form", withBody(WRITER, "POST", `/pages/${ID}/attachments`, multipart, "garbage"), [404, "not_found", "page not found"]],
      ["upload: no write + a form", withBody(READER, "POST", `/pages/${ID}/attachments`, multipart, form(b)), NO_WRITE],
      ...readPathQuery((id) => `/attachments/${id}/content`, "?download=maybe"),
      ...readPathQuery((id) => `/attachments/${id}`, "?download=maybe"),
      ...pathOnly("DELETE", (id) => `/attachments/${id}`, READER),
      ["file: signed out + bad path", get(ANON, "/pages/x/files/y?download=maybe"), VERIFIED],
      ["file: no read + bad id + bad blob + bad query", get(NONE, "/pages/x/files/y?download=maybe"), BAD_ID],
      ["file: no read + bad blob + bad query", get(NONE, `/pages/${ID}/files/y?download=maybe`), BAD_BLOB],
      ["file: no read + bad query", get(NONE, `/pages/${ID}/files/${ID}?download=maybe`), QUERY],
    ]);
  });

  test("search", async () => {
    await check([
      // RawQuery never fails: the query is parsed in the body, after `caller.read()`.
      ["search: signed out", get(ANON, "/search?limit=abc"), VERIFIED],
      ["search: no read + bad query", get(NONE, "/search?limit=abc"), NO_READ],
      ["search: reader + bad query", get(READER, "/search?limit=abc"), [400, "docs_bad_query"]],
      ...queryOnly("/search/quick?limit=abc"),
      ...queryOnly("/quick?limit=abc"),
    ]);
  });

  test("labels", async () => {
    await check([
      ...queryOnly("/labels?limit=abc"),
      ["pages: signed out + bad name", get(ANON, `/labels/${NOT_UTF8}/pages?limit=abc`), VERIFIED],
      ["pages: no read + bad name + bad query", get(NONE, `/labels/${NOT_UTF8}/pages?limit=abc`), BAD_NAME],
      ["pages: no read + bad query", get(NONE, "/labels/x/pages?limit=abc"), QUERY],
      ...pathJson("PUT", (id) => `/pages/${id}/labels`),
      ["set: no write + a body", withBody(READER, "PUT", `/pages/${ID}/labels`, JSON_TYPE, '{"labels":[]}'), NO_WRITE],
      ...pathJson("POST", (id) => `/pages/${id}/labels`),
      ["add: no write + a body", withBody(READER, "POST", `/pages/${ID}/labels`, JSON_TYPE, '{"name":"a"}'), NO_WRITE],
      ["remove: signed out + bad id", bare(ANON, "DELETE", "/pages/x/labels/a"), VERIFIED],
      ["remove: no write + bad id", bare(READER, "DELETE", "/pages/x/labels/a"), BAD_ID],
      ["remove: no write + bad name", bare(READER, "DELETE", `/pages/${ID}/labels/${NOT_UTF8}`), BAD_NAME],
    ]);
  });

  test("backlinks", async () => {
    await check(readPathQuery((id) => `/pages/${id}/backlinks`, "?limit=abc"));
  });

  test("comments", async () => {
    await check([
      ...readPathQuery((id) => `/pages/${id}/comments`, "?kind=nope"),
      ["list: no read + limit not a u32", get(NONE, `/pages/${ID}/comments?limit=abc`), QUERY],
      ...pathJson("POST", (id) => `/pages/${id}/comments`),
      ...pathJson("PATCH", (id) => `/comments/${id}`),
      ...pathOnly("DELETE", (id) => `/comments/${id}`, READER),
      ...pathOnly("POST", (id) => `/comments/${id}/resolve`, READER),
      ...pathOnly("POST", (id) => `/comments/${id}/reopen`, READER),
    ]);
  });

  test("reactions", async () => {
    await check([
      ...jsonOnly("PUT", "/reactions", READER),
      [
        "add: no write + a body",
        withBody(READER, "PUT", "/reactions", JSON_TYPE, `{"target_kind":"page","target_id":"${ID}","emoji":"x"}`),
        NO_WRITE,
      ],
      ["remove: signed out + bad query", bare(ANON, "DELETE", "/reactions"), VERIFIED],
      ["remove: no write + bad query", bare(READER, "DELETE", "/reactions"), QUERY],
      ["remove: no write + a query", bare(READER, "DELETE", `/reactions?target_kind=page&target_id=${ID}&emoji=x`), NO_WRITE],
    ]);
  });

  test("watch", async () => {
    await check([
      ...pathOnly("PUT", (id) => `/pages/${id}/watch`, NONE),
      ...pathOnly("DELETE", (id) => `/pages/${id}/watch`, NONE),
      ...keyOnly("PUT", (key) => `/spaces/${key}/watch`, NONE),
      ...keyOnly("DELETE", (key) => `/spaces/${key}/watch`, NONE),
    ]);
  });

  test("access requests", async () => {
    await check([
      ...pathJson("POST", (id) => `/pages/${id}/access-requests`, NONE),
      ["ask: no read + a body", withBody(NONE, "POST", `/pages/${ID}/access-requests`, JSON_TYPE, '{"level":"view"}'), NO_READ],
      ...pathOnly("DELETE", (id) => `/pages/${id}/access-requests`, NONE),
      ...queryOnly("/access-requests?page_id=x"),
      ["list: no read + limit not a u32", get(NONE, "/access-requests?limit=abc"), QUERY],
      ...pathOptionalJson((id) => `/access-requests/${id}/grant`),
      ...pathOnly("POST", (id) => `/access-requests/${id}/deny`, READER),
    ]);
  });

  test("events", async () => {
    await check([
      ["signed out", get(ANON, "/events"), VERIFIED],
      ["no read", get(NONE, "/events"), NO_READ],
    ]);
  });

  test("pages", async () => {
    await check([
      ...jsonOnly("POST", "/pages", READER),
      // The pages routes read bodies up to 8 MiB. A 3 MiB body is read, then refused as JSON. 9 MiB is too large.
      ["create: no write + 3 MiB", withBody(READER, "POST", "/pages", JSON_TYPE, "x".repeat(3 << 20)), SYNTAX],
      ["create: no write + 9 MiB", withBody(READER, "POST", "/pages", JSON_TYPE, "x".repeat(9 << 20)), TOO_LARGE],
      ...readPathQuery((id) => `/pages/${id}`, "?visit=maybe"),
      ...pathJson("PATCH", (id) => `/pages/${id}`),
      // `PUT /pages/{id}` takes no extractor at all: the moved answer comes before anything else.
      [
        "put: signed out + bad path + bad body",
        withBody(ANON, "PUT", "/pages/x", TEXT_TYPE, "{"),
        [405, "docs_method_moved", "PUT /api/v1/docs/pages/{id} no longer saves content"],
      ],
      ...pathOnly("DELETE", (id) => `/pages/${id}`, READER),
    ]);
  });

  test("spaces", async () => {
    await check([
      ...queryOnly("/spaces?limit=abc"),
      ["list: no read + bad filter", get(NONE, "/spaces?starred=maybe"), QUERY],
      ...jsonOnly("POST", "/spaces", READER),
      // The default 2 MiB limit: the body extractor's 413 comes before the write check.
      ["create: no write + 2 MiB + 1", withBody(READER, "POST", "/spaces", JSON_TYPE, "x".repeat((2 << 20) + 1)), TOO_LARGE],
      ...keyOnly("GET", (key) => `/spaces/${key}`, NONE),
      ...keyJson("PATCH", (key) => `/spaces/${key}`),
      ["delete: signed out + bad key + bad query", bare(ANON, "DELETE", `/spaces/${NOT_UTF8}?confirm=a&confirm=b`), VERIFIED],
      ["delete: no write + bad key + bad query", bare(READER, "DELETE", `/spaces/${NOT_UTF8}?confirm=a&confirm=b`), BAD_KEY],
      ["delete: no write + bad query", bare(READER, "DELETE", "/spaces/eng?confirm=a&confirm=b"), QUERY],
      ...keyOnly("POST", (key) => `/spaces/${key}/restore`, WRITER),
      ["restore: no write", bare(READER, "POST", "/spaces/eng/restore"), NO_WRITE],
      ["restore: not a server admin", bare(WRITER, "POST", "/spaces/eng/restore"), NO_ADMIN],
    ]);
  });

  test("resolve", async () => {
    await check([
      ...queryOnly("/resolve?url=a&url=b"),
      // The missing url is checked in the body, after `caller.read()`.
      ["no read + no url", get(NONE, "/resolve"), NO_READ],
      ["reader + no url", get(READER, "/resolve"), [400, "bad_request", "add ?url=<link>"]],
    ]);
  });

  test("versions", async () => {
    await check([
      ...readPathQuery((id) => `/pages/${id}/versions`, "?limit=abc"),
      ...pathJson("POST", (id) => `/pages/${id}/versions`),
      ...versionPath("GET", (id, n) => `/pages/${id}/versions/${n}?format=nope`, NONE),
      ["get: no read + bad query", get(NONE, `/pages/${ID}/versions/1?format=nope`), QUERY],
      ...versionPath("DELETE", (id, n) => `/pages/${id}/versions/${n}/label`, READER),
      ...versionPath("GET", (id, n) => `/pages/${id}/versions/${n}/diff?against=a&against=b`, NONE),
      ["diff: no read + bad query", get(NONE, `/pages/${ID}/versions/1/diff?against=a&against=b`), QUERY],
      // `against` is parsed in the body, after `caller.read()`.
      ["diff: no read + bad against", get(NONE, `/pages/${ID}/versions/1/diff?against=zz`), NO_READ],
      ...versionPath("POST", (id, n) => `/pages/${id}/versions/${n}/restore`, READER),
    ]);
  });

  test("access", async () => {
    await check([
      ...keyOnly("GET", (key) => `/spaces/${key}/access`, NONE),
      ...keyJson("PUT", (key) => `/spaces/${key}/access`),
      ...pathOnly("GET", (id) => `/pages/${id}/access`, NONE),
      ...pathJson("PUT", (id) => `/pages/${id}/access`),
    ]);
  });

  test("moves and copies", async () => {
    await check([...pathJson("POST", (id) => `/pages/${id}/move`), ...pathJson("POST", (id) => `/pages/${id}/copy`)]);
  });

  test("principals, me, recent", async () => {
    await check([
      ...queryOnly("/principals?limit=abc"),
      ["principals: no read + two bad pairs, the first wins", get(NONE, "/principals?limit=abc&q=a&q=b"), QUERY],
      ["me: signed out", get(ANON, "/me"), VERIFIED],
      ["me: no read", get(NONE, "/me"), NO_READ],
      ...queryOnly("/recent?limit=abc"),
      ["recent: no read + bad filter", get(NONE, "/recent?edited=maybe"), QUERY],
    ]);
  });

  test("tree", async () => {
    await check([
      ["signed out + bad key + bad query", get(ANON, `/spaces/${NOT_UTF8}/tree?include=a&include=b`), VERIFIED],
      ["no read + bad key + bad query", get(NONE, `/spaces/${NOT_UTF8}/tree?include=a&include=b`), BAD_KEY],
      ["no read + bad query", get(NONE, "/spaces/eng/tree?include=a&include=b"), QUERY],
    ]);
  });

  test("live", async () => {
    const auth = { authorization: "Bearer t" };
    await check([
      // `Actor` never rejects and the Caller is resolved in the body: Path and Query answer first.
      ["signed out + bad path + bad query", get(ANON, "/pages/x/live?ack=1&ack=2"), BAD_ID],
      ["signed out + bad query", get(ANON, `/pages/${ID}/live?ack=1&ack=2`), QUERY],
      // Then the origin check, the Caller, read access and the page. The WebSocket handshake comes last.
      ["signed out + no origin", get(ANON, `/pages/${ID}/live`), [403, "docs_bad_origin", "a session WebSocket must come from this server's own pages"]],
      ["signed out + credentials", get(ANON, `/pages/${ID}/live`, auth), VERIFIED],
      ["no read + credentials", get(NONE, `/pages/${ID}/live`, auth), NO_READ],
      ["unknown page + not a socket", get(WRITER, `/pages/${ID}/live`, auth), [404, "not_found", "page not found"]],
    ]);
  });

  test("unfurl", async () => {
    await check([
      ...queryOnly("/unfurl?url=a&url=b"),
      ...jsonOnly("POST", "/unfurl/batch", NONE),
      ["batch: no read + a body", withBody(NONE, "POST", "/unfurl/batch", JSON_TYPE, '{"urls":[]}'), NO_READ],
      ...jsonOnly("POST", "/unfurl/sign", NONE),
      ["sign: no read + a body", withBody(NONE, "POST", "/unfurl/sign", JSON_TYPE, '{"urls":[]}'), NO_READ],
      ...queryOnly("/unfurl/image?u=a&u=b"),
    ]);
  });

  test("content", async () => {
    await check([
      ...pathJson("PUT", (id) => `/pages/${id}/content`),
      ["put: no write + 3 MiB", withBody(READER, "PUT", `/pages/${ID}/content`, JSON_TYPE, "x".repeat(3 << 20)), SYNTAX],
      ...pathJson("POST", (id) => `/pages/${id}/ops`),
      ...readPathQuery((id) => `/pages/${id}/state`, "?sv=a&sv=b"),
    ]);
  });

  test("templates", async () => {
    await check([
      ...queryOnly("/templates?limit=abc"),
      ["list: no read + bad filter", get(NONE, "/templates?space=a&space=b"), QUERY],
      ...jsonOnly("POST", "/templates", READER),
      // Without a space the handler needs a server admin, checked after the body.
      ["create: not a server admin + not JSON", withBody(WRITER, "POST", "/templates", TEXT_TYPE, "{}"), NOT_JSON],
      ["create: not a server admin + wrong JSON", withBody(WRITER, "POST", "/templates", JSON_TYPE, '"x"'), DATA],
      ["create: not a server admin", withBody(WRITER, "POST", "/templates", JSON_TYPE, '{"name":"T"}'), NO_ADMIN],
      ...pathOnly("GET", (id) => `/templates/${id}`, NONE),
      ...pathJson("PATCH", (id) => `/templates/${id}`),
      ...pathOnly("DELETE", (id) => `/templates/${id}`, READER),
      ...pathJson("POST", (id) => `/templates/${id}/use`),
    ]);
  });

  test("trash", async () => {
    await check([
      ...pathOptionalJson((id) => `/pages/${id}/restore`),
      ...pathOnly("DELETE", (id) => `/pages/${id}/forever`, READER),
      ...queryOnly("/trash?limit=abc"),
      ["list: no read + bad filter", get(NONE, "/trash?space=a&space=b"), QUERY],
    ]);
  });
});
