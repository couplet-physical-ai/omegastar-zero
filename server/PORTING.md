# Porting a module from Rust to TypeScript

The server is one bun package (`server/`). Every module lives in `server/src/modules/<id>/` and imports
the foundation from `server/src/core/index.ts` (the port of `omz-core`). The wire behaviour must not change:
same paths, methods, status codes, headers, JSON field names (snake_case on the wire, as serde wrote them),
null versus absent, error codes, list order and cursors.

## Layout of a module

```text
server/src/modules/tasks/
  index.ts          spec() and every pub item other modules use (camelCase names, types PascalCase)
  routes.ts         the Hono router
  openapi.json      the module's OpenAPI document, byte-equal to the Rust `(spec.openapi)()` output
  migrations/       byte-identical copies of crates/omz-tasks/migrations/*.sql
  migrations/index.ts
  *.test.ts         ports of the Rust tests, colocated
```

## The module contract

```ts
import { Hono } from "hono";
import { type ModuleSpec, Migrator, type OmzEnv, type OpenApi } from "../../core/index.ts";
import doc from "./openapi.json" with { type: "json" };
import m12000 from "./migrations/12000_tasks.sql" with { type: "text" };

export const ID = "tasks";
export const MIGRATOR = Migrator.fromFiles({ "12000_tasks.sql": m12000 });

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Tasks",
    defaultEnabled: true,
    migrations: MIGRATOR,          // null when the crate has no migrations
    routes,                        // (state: AppState) => Hono<OmzEnv>
    openapi: () => structuredClone(doc) as OpenApi,
  };
}
```

`server/src/server/modules.ts` lists every module in the order of `crates/omz-server/src/modules.rs`.
Uncomment your own two lines there (the import and the entry) and change nothing else.

Migrations: copy the `.sql` files byte for byte (`cp`, never retype them). The runner uses sqlx's
`omz._sqlx_migrations` table and SHA-384 checksums, so a v0.2.5 database upgrades in place. Keep the versions
in the crate's range (AGENTS.md). Import each file with `with { type: "text" }`; `bun build --compile` embeds it.

## Routes and handlers

```ts
import { Hono } from "hono";
import { z } from "zod";
import {
  type AppState, actorOf, audit, jsonBody, ListQuery, OmzError, type OmzEnv, Page, pathUuid,
  queryParams, requireV7,
} from "../../core/index.ts";

const NewTask = z.object({
  id: z.uuid().optional(),           // serde: Option<Uuid>
  title: z.string(),
  due: z.string().nullable().optional(),
});

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();

  // GET /api/v1/tasks?limit=&cursor=     (axum: Query<ListQuery>)
  app.get("/api/v1/tasks", async (c) => {
    actorOf(c).require("tasks:read");              // throws 401 for anonymous, 403 otherwise
    const query = ListQuery.fromQuery(c.req.query());
    const after = query.cursorKey((v) => z.tuple([z.string(), z.uuid()]).parse(v));
    const sql = state.db().sql;                    // throws 503 not_ready before setup
    const rows = await sql.unsafe(
      "SELECT id, title, created_at FROM omz.tasks_items " +
        "WHERE ($1::timestamptz IS NULL OR (created_at, id) < ($1, $2)) " +
        "ORDER BY created_at DESC, id DESC LIMIT $3",
      [after?.[0] ?? null, after?.[1] ?? null, query.fetch()],
    );
    return c.json(Page.fromRows([...rows], query, (r) => [r.created_at, r.id]));
  });

  // POST /api/v1/tasks                    (axum: Json<NewTask>)
  app.post("/api/v1/tasks", async (c) => {
    const actor = actorOf(c);
    actor.require("tasks:write");
    const body = await jsonBody(c, NewTask);       // 415 / 400 / 422 exactly as axum's Json
    const id = requireV7(body.id);                 // 400 invalid_id unless a v7 UUID
    if (body.title.trim() === "") throw OmzError.field("invalid_title", "title", "A title is required");
    const db = state.db();
    const task = await db.sql.begin(async (tx) => {
      const [row] = await tx.unsafe(
        "INSERT INTO omz.tasks_items (id, title) VALUES ($1, $2) RETURNING id, title, created_at",
        [id, body.title],
      );
      await audit.record(tx, actor, "tasks.create", `task:${id}`, { title: body.title });
      return row;
    });
    return c.json(task, 201);
  });

  // DELETE /api/v1/tasks/{id}             (axum: Path<Uuid>; route syntax {id} becomes :id)
  app.delete("/api/v1/tasks/:id", async (c) => {
    actorOf(c).require("tasks:write");
    const id = pathUuid(c, "id");                  // 400 "Invalid URL: Cannot parse `id` …" as axum
    const done = await state.db().sql.unsafe("DELETE FROM omz.tasks_items WHERE id = $1", [id]);
    if (done.count === 0) throw OmzError.notFound("task");
    return c.body(null, 204);
  });

  return app;
}
```

Rules that matter for parity:

- Handlers **throw** `OmzError`; the server's `onError` renders contract/errors.md. Constructors mirror the Rust
  variants: `badRequest(code, msg)`, `invalid(code, msg, fields)`, `field(code, field, msg)`, `unauthorized()`,
  `forbidden(permission)`, `notFound(what)`, `conflict(code, msg)`, `notReady()`, `upstream(service, cause)`,
  `db(cause)`, `json(cause)`, `domain(status, code, msg, hint)`. Raw postgres.js errors thrown from a handler map
  as sqlx errors did (unique violation 409 `already_exists`, foreign key 422 `invalid_reference`, lock timeout
  503 `db_busy`, other 500 `database_error`). `one(rows)` is sqlx's `fetch_one` (404 `not_found` on no row).
- Extractors reproduce axum's rejections (plain text outside `/api/`, the JSON error shape under it):
  `jsonBody(c, schema)` (Json), `queryParams(c, schema)` (Query; values arrive as strings, use `z.coerce`),
  `pathParam(c, name)` / `pathUuid(c, name)` (Path), `multipart(c)` (Multipart), `bodyBytes(c)` (Bytes).
  Every body extractor stops at axum's `DefaultBodyLimit` of 2 MiB (413 `body_too_large`); a route that raised
  the limit in Rust uses `app.post(path, bodyLimit(50 << 20), handler)` (`bodyLimit(null)` = disabled).
- Use zod `z.object` (strips unknown keys, as serde does) and `.strict()` only where the Rust struct had
  `#[serde(deny_unknown_fields)]`. `Option<T>` is `.optional()` or `.nullable().optional()` as serde accepted.
- JSON responses: build objects with the exact serde field names and order of the Rust struct. `Option` fields
  serialize as `null` unless the Rust had `skip_serializing_if`, in which case leave the key out.
- Timestamps: `timestamptz` columns come out of `Db` already as chrono's text (`2026-12-19T10:00:00.123456Z`).
  Never pass them through `Date`. Use `nowTimestamp()`, `chronoTimestamp(pgText)`, `timestampMicros(text)` when
  you need them in code. `int8` columns come out as numbers; `jsonb` as parsed JSON; `uuid` as lower-case text.
- SQL: keep the Rust SQL text and `$n` binds (`sql.unsafe(text, params)`), or tagged templates. Bind JSON with
  `sql.json(value)` (`jsonParam(sql, value)`), arrays with `sql.array(values)` when the type is not obvious.
- Transactions: `await db.sql.begin(async (tx) => { … })`; pass `tx` to `audit.record` and `settings.set`.
- Pagination: `ListQuery.fromQuery(c.req.query())`, fetch `query.fetch()` rows in key order, then
  `Page.fromRows(rows, query, rowToKey)`. Keys are serialized as serde_json did: a Rust tuple is an array,
  `Uuid` a string, `i64` a number, `DateTime<Utc>` chrono text.
- Actor: `actorOf(c)` (or `c.get("actor")`). `actor.data` is the serde shape (`kind`, `id`, `key_id`…).
- Shared per-state values (Rust `state.extension::<T>(init)`): `state.extension(MY_KEY, init)` with one module
  level `const MY_KEY = Symbol("tasks.hub")`.
- WebSockets: `app.get(path, upgradeWebSocket((c) => ({ onOpen, onMessage, onClose })))` with `upgradeWebSocket`
  from core; the server hands the shared `websocket` handler to `Bun.serve`.
- Outgoing HTTP: `state.http().fetch(url, init)` (User-Agent `omegastar-zero/<version>`, 60 s timeout,
  `timeoutMs` to change it); wrap failures as `OmzError.upstream("keycloak", error)`.
- Logging: `const log = logger("omz_tasks")`; `log.info("message", { key: value })`.
- Background tasks the Rust `start(&state)` spawned: export `start(state)` and start timers there.

## Wire formats: floats, JSON values, timestamps, logs

- **Floats.** serde_json 1.0.157 (the locked version) writes `f64` with zmij: `1000.0`, `0.1`, `1e+21`, `1e-6`;
  `JSON.stringify` writes `1000`, `0.1`, `1e+21`, `0.000001`. Wrap every field Rust typed as `f64`/`f32` with
  `f64(n)` (core): it serializes through `JSON.rawJSON` with serde's exact text (NaN and infinities as `null`), so
  `c.json`, `JSON.stringify` and `jsonText` all write what Rust wrote. `F64` has `valueOf()`, so arithmetic works;
  `num(x)` reads a number that may be an `F64` or a raw big integer.
- **`serde_json::Value`.** A `json!` object or a `Value` field kept keys sorted (BTreeMap; the lock has no
  `preserve_order`), integers exact up to u64/i64, and floats in serde's text. `sortKeys(obj)` sorts what you
  build by hand. `parseJson(text)` reads upstream bodies the way Rust's `serde_json::from_str::<Value>` did:
  sorted keys, exact big integers (`JSON.rawJSON`), and `F64` markers exactly where JavaScript would write a
  float differently (`7.0`, `1e-6`); passing the result on re-emits serde's text. `Db` reads `json`/`jsonb`
  columns with `parseJson`. For `Value` fields inside a request body use `jsonValue(c)` after `jsonBody`.
  The CLI prints server answers with `parseJsonKeepingNumbers(text)` (every number and key order kept byte for byte).
- **Arrays.** `db.sql` (and every transaction, savepoint and reserved connection made from it) binds plain JS
  arrays as typed Postgres arrays, as sqlx bound `Vec<T>`: `boolean[]` as `bool[]`, `bigint[]` as `int8[]`,
  `Uint8Array[]` as `bytea[]`, strings as `text[]`, `null` elements as SQL `NULL`. Where the server cannot infer
  the type (`unnest($1)`, `$1::uuid[]` is fine), say it: `arr(values, "uuid" | "int8" | "bool" | "bytea" | "jsonb" |
  "timestamptz" | …)`. Never hand-build array literals; drop local wrappers.
- **Transactions.** Use `db.transaction(fn)` or `transaction(sql, fn)`, not `sql.begin`: when `fn` turns a failed
  statement into its own error (a unique violation into a domain error), the caller gets `fn`'s error after
  the rollback; postgres.js alone rejects with the statement's error.
- **Database URL.** `Db.connect(url)` reads the URL as sqlx-postgres did (`PG*` defaults, `.pgpass`, `sslmode`,
  `sslrootcert`, `options`, `application_name`); `db.url()`, `db.connectOptions()` and `toUrlLossy(options)` give
  it back for services that need a `DATABASE_URL`.
- **jsonb binds.** `jsonParam(sql, value)` binds JSON `null` as JSON `null` (postgres.js alone sends SQL NULL).
  Pass values, never pre-stringified JSON.
- **Timestamps.** Database timestamps arrive as chrono text from `Db`. Server-made ones (`Utc::now()` in Rust):
  - serialized directly by serde (never stored): `nowTimestamp()`, nanoseconds (wall clock plus monotonic
    sub-millisecond digits, `nowNanos()`), chrono's `AutoSi` trimming to 0, 3, 6 or 9 digits;
  - stored in PostgreSQL and answered from the stored value: `nowTimestampDb()` (whole microseconds, truncated
    as sqlx sent them) or `toDbPrecision(text)`.
  `timestampFromNanos`, `timestampFromMicros` and `timestampMicros` convert. Never format timestamps with `Date`.
- **Logs.** `logger("omz_<crate>")` writes tracing-subscriber's `fmt` lines on stderr
  (`2026-12-19T10:00:00.123456Z  INFO omz_docs: message key=value`), filtered by `RUST_LOG` directives, colored only
  on a terminal. Keep the Rust messages and field names.

## OpenAPI

`/api/openapi.json` must equal the Rust server's, because MCP tools, CLI commands and older clients come from it.
A module's `openapi()` returns its fragment as a plain JSON object, exactly what the Rust module's
`(spec.openapi)()` serialized to (utoipa: paths, operationIds, parameters, request bodies, responses,
`components.schemas`, tags). Keep it as `openapi.json` next to `index.ts`, sliced from the golden document of
`tests/parity/golden/` (the paths under your prefix plus every schema they reference), and check it against the
golden file in a test. The server merges the fragments of the enabled modules with utoipa's merge semantics
(`mergeOpenApi`) and serializes with `serializeOpenApi`. Modules with dynamic documents (platform's config APIs,
services) export an async function that returns an `OpenApi` built the same way.

When you add or change a route, change `openapi.json` in the same commit, and keep a test that every operation
in it has a route (method + path) and every `/api/v1/<id>` route has an operation.

## Tests

```ts
import { describe, expect, test } from "bun:test";
import { Actor } from "../../core/index.ts";
import { TempDb, fixedAuthenticator, moduleApp, testState } from "../../core/testing.ts";
import { spec } from "./index.ts";

describe("tasks", () => {
  test("create then delete", async () => {
    const temp = await TempDb.create();
    if (temp === null) return;                           // OMZ_TEST_DATABASE_URL unset
    const admin = Actor.user({ id: crypto.randomUUID(), email: "a@example.com", roles: ["admin"] });
    const state = testState([spec()], { authenticator: fixedAuthenticator(admin) });
    await state.attachDb(await temp.connect());          // migrates core + the module
    const app = moduleApp(state);                        // routes + auth + error handler
    const created = await app.request("/api/v1/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Ship" }),
    });
    expect(created.status).toBe(201);
    await state.db().close();
    await temp.drop();
  });
});
```

Load the database URL with `set -a; . /data/omz/v03/keys/test-db.env; set +a` before `bun test` (the file has no `export`). Every Rust test (inline and
`tests/`) gets a TS twin with the same cases. Run only your own tests while porting.

## Exports for other modules

Every Rust `pub` item another crate uses is exported from `server/src/modules/<id>/index.ts` under its camelCase
name (`omz_notify::send` → `send`). Import other modules by those names even before they exist; missing exports
are fixed at integration, never by editing another thread's files.
