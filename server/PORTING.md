# Porting a module from Rust to TypeScript

This page records how v0.3.0 ported the Rust modules. To add a new module, follow [docs/build/server.md](../docs/build/server.md) instead.

The Rust reference is the `v0.2.5` tag, where `git show v0.2.5:crates/omz-<module>/…` shows any of its files.
Of the Rust crates only `crates/omz-profile` is still in the tree. The server is one Bun package at `server/`.

Every module lives in `server/src/modules/<id>/` and imports its foundation from `server/src/core/index.ts`.
The foundation corresponds to `omz-core`.

Wire behavior must remain unchanged.
Preserve paths, methods, status codes, headers, error codes, list order, and cursors.
JSON field names remain snake_case, as serde wrote them. Preserve null versus absent values.

## Layout of a module

```text
server/src/modules/tasks/
  index.ts          spec() and every pub item other modules use (camelCase names, types PascalCase)
  routes.ts         the Hono router
  model.ts          the request schemas (zod) that validate bodies and queries
  openapi.ts        the OpenAPI registry: model.ts schemas and every operation, generated into the fragment
  migrations/       byte-identical copies of v0.2.5's crates/omz-tasks/migrations/*.sql
  migrations/index.ts
  *.test.ts         ports of the Rust tests, colocated
```

## The module contract

```ts
import { Hono } from "hono";
import { type ModuleSpec, Migrator, type OmzEnv } from "../../core/index.ts";
import { openapi } from "./openapi.ts";
import m12000 from "./migrations/12000_tasks.sql" with { type: "text" };

export const ID = "tasks";
export const MIGRATOR = Migrator.fromFiles({ "12000_tasks.sql": m12000 });

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Tasks",
    defaultEnabled: false,
    migrations: MIGRATOR,          // null when the crate has no migrations
    routes,                        // (state: AppState) => Hono<OmzEnv>
    openapi,                       // () => OpenApi, generated from zod (see OpenAPI below)
  };
}
```

`server/src/server/modules.ts` lists every module in the order of v0.2.5's `crates/omz-server/src/modules.rs`.
Add your module's import and its entry there, and change nothing else.

Copy migration `.sql` files byte for byte with `git show v0.2.5:<path> > <file>`. Never retype them.
The runner uses sqlx's `omz._sqlx_migrations` table and SHA-384 checksums.
Existing v0.2.5 databases upgrade in place.
Keep migration versions in the crate's range from `AGENTS.md`.
Import each file with `with { type: "text" }`. `bun build --compile` embeds the migrations.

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

Handlers throw `OmzError`. The server's `onError` renders `contract/errors.md`.
Constructors mirror the Rust variants: `badRequest(code, msg)`, `invalid(code, msg, fields)`, `field(code, field, msg)`,
`unauthorized()`, `forbidden(permission)`, `notFound(what)`, `conflict(code, msg)`, `notReady()`,
`upstream(service, cause)`, `db(cause)`, `json(cause)`, and `domain(status, code, msg, hint)`.

Raw postgres.js errors from handlers map to sqlx-style errors.
Unique violations return 409 `already_exists`. Foreign-key violations return 422 `invalid_reference`.
Lock timeouts return 503 `db_busy`. Other errors return 500 `database_error`.
`one(rows)` matches sqlx's `fetch_one` and returns 404 `not_found` when no row exists.

Extractors reproduce axum's rejections. Outside `/api/`, they return plain text.
Under `/api/`, they return the JSON error shape.

`jsonBody(c, schema)` corresponds to Json. `queryParams(c, schema)` corresponds to Query.
Query values arrive as strings, so use `z.coerce`.

`pathParam(c, name)` and `pathUuid(c, name)` correspond to Path.
`multipart(c)` corresponds to Multipart. `bodyBytes(c)` corresponds to Bytes.

Every body extractor enforces axum's `DefaultBodyLimit` of 2 MiB and returns 413 `body_too_large`.

A route that raised the Rust limit uses `app.post(path, bodyLimit(50 << 20), handler)`.
`bodyLimit(null)` disables the limit.

Use zod `z.object` to strip unknown keys, as serde does.
Use `.strict()` only where the Rust struct had `#[serde(deny_unknown_fields)]`.
`Option<T>` uses `.optional()` or `.nullable().optional()` as serde accepted.

JSON responses must keep the Rust struct's serde field names and order.
`Option` fields serialize as `null` unless Rust used `skip_serializing_if`.
Omit those keys instead.

`Db` returns `timestamptz` columns as chrono text, such as `2026-12-19T10:00:00.123456Z`.
Never pass timestamps through `Date`.
Use `nowTimestamp()`, `chronoTimestamp(pgText)`, or `timestampMicros(text)` in code.
`int8` columns become numbers. `jsonb` becomes parsed JSON. `uuid` becomes lower-case text.

Keep Rust SQL text and `$n` binds with `sql.unsafe(text, params)` or tagged templates.
Bind JSON with `sql.json(value)` or `jsonParam(sql, value)`.
Bind arrays with `sql.array(values)` when Postgres cannot infer their type.

Use `await db.sql.begin(async (tx) => { … })` for transactions.
Pass `tx` to `audit.record` and `settings.set`.

`ListQuery.fromQuery(c.req.query())` parses pagination parameters.
Fetch `query.fetch()` rows in key order, then call `Page.fromRows(rows, query, rowToKey)`.
Serde serializes tuple keys as arrays, `Uuid` as strings, `i64` as numbers, and `DateTime<Utc>` as chrono text.

Use `actorOf(c)` or `c.get("actor")` to get the actor.
`actor.data` uses the serde shape with `kind`, `id`, and `key_id` fields.

Rust `state.extension::<T>(init)` values use `state.extension(MY_KEY, init)`.
Define one module-level key, such as `const MY_KEY = Symbol("tasks.hub")`.

WebSockets use `app.get(path, upgradeWebSocket((c) => ({ onOpen, onMessage, onClose })))`.
Import `upgradeWebSocket` from core. The server passes the shared `websocket` handler to `Bun.serve`.

Outgoing HTTP uses `state.http().fetch(url, init)`.

Requests use User-Agent `omegastar-zero/<version>` and a 60 s timeout.
Set `timeoutMs` to change the timeout. Wrap failures as `OmzError.upstream("keycloak", error)`.

Log with `const log = logger("omz_tasks")` and `log.info("message", { key: value })`.
Export `start(state)` for background tasks spawned by Rust `start(&state)`.
Start module timers from the exported function.

## Wire formats: floats, JSON values, timestamps, logs

serde_json 1.0.157, the locked version, writes `f64` values with zmij.
Examples include `1000.0`, `0.1`, `1e+21`, and `1e-6`.
`JSON.stringify` writes those values as `1000`, `0.1`, `1e+21`, and `0.000001`.

Wrap every Rust `f64` or `f32` field with core's `f64(n)`.
It serializes through `JSON.rawJSON` using serde's exact text. NaN and infinities serialize as `null`.
`c.json`, `JSON.stringify`, and `jsonText` then write Rust's representation.
`F64` has `valueOf()`, so arithmetic works. `num(x)` reads either an `F64` or a raw big integer.

A `json!` object or `serde_json::Value` field sorts keys with BTreeMap.
The lock has no `preserve_order` option.

Integers remain exact through u64/i64, and floats use serde's text.
`sortKeys(obj)` sorts objects built by hand.

`parseJson(text)` reads upstream bodies with Rust's `serde_json::from_str::<Value>` behavior.
It sorts keys and preserves exact big integers with `JSON.rawJSON`.
It adds `F64` markers where JavaScript writes different float text.

Examples include `7.0` and `1e-6`. Re-emitting the parsed result preserves serde's text.

`Db` reads `json` and `jsonb` columns with `parseJson`.
Use `jsonValue(c)` after `jsonBody` for `Value` request fields.

The CLI prints answers with `parseJsonKeepingNumbers(text)`.
The parser preserves every number and key order byte for byte.

`db.sql` binds plain JavaScript arrays as typed Postgres arrays, matching sqlx's `Vec<T>` binds.
Transactions, savepoints, and reserved connections created from `db.sql` use typed array binds too.
`boolean[]` maps to `bool[]`, `bigint[]` to `int8[]`, `Uint8Array[]` to `bytea[]`, and strings to `text[]`.
Null array elements map to SQL `NULL`.

When Postgres cannot infer a type, use `arr(values, "uuid" | "int8" | "bool" | "bytea" | "jsonb" | "timestamptz" | …)`.
`unnest($1)` needs an explicit type. `$1::uuid[]` already provides one.
Never hand-build array literals. Remove local wrappers.

`db.transaction(fn)` and `transaction(sql, fn)` preserve callback errors after rollback.
`fn` can convert a failed statement, such as a unique violation, into a domain error.
Callers receive the error from `fn` after rollback. With `sql.begin`, postgres.js rejects with the statement's error.

`Db.connect(url)` supports sqlx-postgres connection behavior.
Supported settings include `PG*` defaults, `.pgpass`, `sslmode`, `sslrootcert`, `options`, and `application_name`.
Services that need a `DATABASE_URL` can use `db.url()`, `db.connectOptions()`, and `toUrlLossy(options)`.

`jsonParam(sql, value)` binds JSON `null` as JSON `null`.
Postgres.js alone sends SQL `NULL` for JSON null. Pass values directly and do not pre-stringify JSON.

Database timestamps arrive from `Db` as chrono text. Rust server timestamps come from `Utc::now()`.
Use `nowTimestamp()` for values serialized directly by serde without storage.

`nowNanos()` uses wall-clock time plus monotonic sub-millisecond digits.
Chrono's `AutoSi` trims to 0, 3, 6, or 9 digits.

Use `nowTimestampDb()` for timestamps stored in PostgreSQL and returned from the database.
It truncates to whole microseconds, matching sqlx output.
`toDbPrecision(text)` also converts to database precision.

`timestampFromNanos`, `timestampFromMicros`, and `timestampMicros` convert timestamps.
Never format timestamps with `Date`.

`logger("omz_<crate>")` writes tracing-subscriber's `fmt` lines on stderr.
A sample line is `2026-12-19T10:00:00.123456Z  INFO omz_docs: message key=value`.
`RUST_LOG` directives filter the output. Terminal output is colored.
Keep Rust log messages and field names.

## OpenAPI

`/api/openapi.json` must match the Rust server's output byte for byte.
MCP tools, CLI commands, and older clients depend on `/api/openapi.json`.

A module's `openapi()` returns the fragment serialized from Rust's `(spec.openapi)()`.
Fragments contain utoipa paths, operationIds, parameters, request bodies, responses, `components.schemas`, and tags.

The server merges enabled-module fragments with utoipa semantics through `mergeOpenApi`.
It serializes keys in utoipa order with `serializeOpenApi`.

Platform config APIs and services have dynamic documents.
Their modules export an async function that returns `OpenApi`.

The fragment is **generated from zod** with `@asteasolutions/zod-to-openapi`.
The request schema also documents validation, preventing drift.
Register the `model.ts` schemas unchanged and declare every operation in `openapi.ts`:

```ts
// openapi.ts
import { z } from "zod";
import { moduleOpenApi, OpenApiRegistry, type OpenApi } from "../../core/index.ts";
import { NewTask, ListParams } from "./model.ts";

const registry = new OpenApiRegistry();

// Request schemas: the model.ts ones, unchanged. `register` returns a copy that is written as a `$ref`;
// use that copy wherever another schema or an operation refers to it.
const NewTaskRef = registry.register("NewTask", NewTask);

// Answers are TypeScript interfaces in the module; describe them with zod for the document only.
const Task = registry.register(
  "Task",
  z
    .object({
      id: z.uuid(),
      title: z.string().describe("What the task is."),
      due: z.iso.datetime().nullish(),
    })
    .describe("One task."),
);

registry.registerPath({
  method: "post",
  path: "/api/v1/tasks/projects/{id}/tasks",   // the OpenAPI path ({id}), not Hono's (:id)
  tags: ["tasks"],
  summary: "Create a task",
  operationId: "tasks.create",
  "x-omz-destructive": true,             // extensions go on the operation as they are
  request: {
    params: z.object({ id: z.uuid().describe("Project id") }),
    query: ListParams,                   // a model.ts query schema
    body: { content: { "application/json": { schema: NewTaskRef } }, required: true },
  },
  responses: {
    "201": { description: "The new task", content: { "application/json": { schema: Task } } },
    "409": { description: "title_taken" },
  },
});

export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "omz-tasks",                  // the crate name utoipa used
    description: "Omegastar Zero Tasks module: …",
    tags: [{ name: "tasks", description: "…" }],   // leave out when the golden has no `tags`
  });
}
```

`moduleOpenApi(registry, { title, description?, license?, version?, tags? })` runs `OpenApiGeneratorV31`.
The generator sets `unionPreferredType: "oneOf"` and `sortComponents: "alphabetically"`.
Core applies `adaptGenerated`, followed by utoipa normalization.

`version` defaults to core's `VERSION`. `license` defaults to Apache-2.0, as in each Rust crate.
Use `null` for no license.

Generation runs once per registry. Each call returns its own copy.
`ModuleSpec.openapi` remains `() => OpenApi`.
An unconverted module retains its `openapi.json` until conversion.

Core extends zod with `.openapi(…)` when it loads. Import `z` from "zod" as usual.
A file calling `.openapi(…)` at its top level must first import from core, such as `core/index.ts`.
`.describe(…)` needs no core import.

Write descriptions with `.describe("…")` or `.meta({ description })`.
Use `.openapi({ … })` for document-only keys such as `example`, `format`, `param`, and `propertyNames`.

Core preserves serde metadata when `.openapi(…)` copies a schema.
Zod's `.describe` and `.meta` also preserve metadata.

`serde(value(), { default: true }).openapi({ description })` still defaults a missing field.
`serde(T.nullish(), { doubleOption: true }).openapi(…)` still distinguishes missing from `null`.

Core stores `serde(schema, meta)` data under zod's `serde` metadata key.
Read the metadata with `schema.meta().serde`.

The adapter applies these utoipa conventions:

- Empty `webhooks`, component maps, and response `description: ""` are omitted.
  A `$ref` keeps sibling fields such as `description` instead of using `allOf`.
- A body field with `Option<Ref>` uses `Ref.nullish()` or `.nullable()` on a registered schema.
  Utoipa writes `oneOf: [{ $ref }, { type: "null" }]`.
  `Ref.describe("…").nullish()` puts the description next to `$ref`.
  `Ref.nullish().describe("…")` inlines the schema, so describe the ref instead.
- Fields with `#[serde(default)]` use `serde(T, { default: true })` or `fieldDefault`.
  Utoipa leaves those fields optional and omits `default`.
  A struct container default such as `serde(z.object(…), { default: true })` stays required.
- Parameter schemas are never nullable and have no `default`.
  The library copies a schema description to its parameter; utoipa does not.
  Query fields can use `.nullish()`, `.default()`, and `.describe()`.
  An `Option<Ref>` query parameter is a plain `$ref`.
  Use `Ref.describe("…").optional()` or `Ref.openapi({ param: { description: "…" } }).nullish()`.
  `Ref.nullish().describe("…")` inlines the enum.
- Core's serde builders write utoipa's types in bare form.
  Modifiers include `.openapi(…)`, `.describe(…)`, `.meta(…)`, `.nullable()`, `.optional()`, and `.default(…)`.
  Serde metadata can also wrap builders. Examples include:
  `serde(u16().optional(), { default: true })` and `serde(datetime().nullish(), { doubleOption: true })`:

| Builder | Schema |
|---------|--------|
| `u8()` `u16()` `u32()` | `integer`, `int32`, `minimum: 0` |
| `u64()` `u64Exact()` | `integer`, `int64`, `minimum: 0` |
| `usize()` `usizeExact()` | `integer`, `minimum: 0` |
| `i8()` `i16()` `i32()` | `integer`, `int32` |
| `i64()` `i64Exact()` | `integer`, `int64` |
| `isize()` `isizeExact()` | `integer` |
| `f32()` / `f64Num()` | `number`, `float` / `double` |
| `uuid()` | `string`, `uuid` |
| `datetime()` `datetimeDb()` | `string`, `date-time` |
| `naiveDate()` | `string`, `date` |

An explicit `.openapi({ format, minimum })` takes precedence.
Bigint defaults or examples, such as `i64Exact().default(5n)`, serialize as exact JSON integers above 2^53.
Use `i64Exact()` rather than a `z.bigint().openapi({ type: "integer", … })` stand-in.

### Naming a schema in place

`registry.register("X", schema)` returns a named copy.
Schemas that embed the original still inline it.

`named(registry, "X", schema)` in `core/openapi-zod.ts` names the schema itself.
Every embedder writes `$ref: X` and registers the component.
The function returns the named schema without changing validation. Name each schema once.

`.meta({ id: "X" })` also creates a `$ref` component, but returns a copy.
Zod rejects duplicate ids.

For library differences from utoipa, write the following explicitly:

- JSDoc is not read. Put Rust doc text in `.describe("…")`.
- `Option<T>` uses `T.nullish()`. It writes `[T, "null"]` and omits the field from `required`.
  Core serde also accepts `.optional()` and `.nullable()`.
  A helper such as `option(T) = T.nullish()` can be typed as optional.
- Plain zod `z.int32()` becomes `{"type":"number"}`.
  Use `i32()` or `u16()`, or use `z.int().openapi({ format: "int32" })`.
  `z.number().int()` has no format, while `i64()` produces int64.
- The library writes path parameters before query parameters. Utoipa kept declaration order.
  When the golden puts query parameters first, pass them as plain `parameters` on the operation.
  Use `parameters: [{ name, in: "query", description, required: false, schema: { … } }]`.
  The library writes those query parameters first.
- The library copies a schema description to the parameter. Utoipa does not.
  Add `.openapi({ param: { description: undefined } })` when the generated parameter should omit the schema description.
- `value()` and `z.unknown()` are omitted from `required` by default.
  Use `value().nonoptional()` to mark a required `serde_json::Value`.
  Core serde treats `nonoptional` as a plain wrapper, so validation does not change.
- An opaque object uses `{"type":"object"}`.
  `z.object({})` adds `properties: {}`.
  Use `z.custom<Record<string, unknown>>((v) => typeof v === "object" && v !== null).openapi({ type: "object" })`.
  For nullable objects, use `.openapi({ type: ["object", "null"] })` because `.nullable()` loses the null type.
- A custom `type` in `.meta()` or `.openapi()` replaces the generated schema at its declaration site.
  Specify every needed property. Arrays need `items`, and `.default()` adds no `default` property.
  A custom type can document an optional serde `Option` as `["string", "null"]`.
- `z.record(z.string(), T)` writes no `propertyNames` for `HashMap` keys.
  Add `.openapi({ propertyNames: { type: "string" } })` where the golden includes `propertyNames`.
- `.default(x)` writes `default: x`. Utoipa writes a default only for a struct with a container-level default.
  The container can use `#[serde(default)]` or `#[schema(default)]`.
  For a field with `#[serde(default)]`, use `serde(T, { default: true })`.
  Parsing stays the same, the field is not required, and no `default` is written.
- For bodies without a schema, use `content: { "image/*": {} }`.
  A response without a body uses `{ description }`.
- The generator overflows the stack on registered `z.json()` schemas.
  Use `value()` in registered schemas instead.

Generate declarations from `openapi.json` with this command:

`mkdir -p /data/scratch/codegen && cd /data/scratch/codegen && bun /data/omz/v03/libs/openapi/codegen.ts <module-id>`

The command writes `gen/<module-id>.ts` in the current directory.
It creates one `registry.register` declaration per schema and one `registerPath` declaration per operation.

The output applies every quirk above. A byte-for-byte golden check matched all 18/18 fragments.

Copy the output into `openapi.ts`.
Replace its first four lines with the imports above and `const registry = new OpenApiRegistry();`.
Replace the `info`/`tags` exports with `export function openapi()`, and replace `{} as any` with `{}`.

Swap generated request schemas for the `model.ts` schemas one at a time.
Run the golden test after each swap.
`src/core/testdata/openapi-zod/` has two worked examples.
The mentions example uses schemas from its `model.ts`.
The people example shows codegen output.

The following test compares each fragment with the golden, byte for byte:

```ts
import { test } from "bun:test";
import { expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";
import { spec } from "./index.ts";

test("the fragment is v0.2.5's", () => expectOpenApiMatchesGolden(spec()));  // core/testdata/openapi/<id>.json
```

`openapi-zod.test.ts` runs the golden check for every module in the composed server.
It also checks that module fragments merge into the served document.

Keep `openapi.ts` synchronized with every route change in the same commit.

Test that every documented operation has a route by method and path.
Test that every `/api/v1/<id>` route has a documented operation.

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

Load the database URL before `bun test` with this command:

`set -a; . /data/omz/v03/keys/test-db.env; set +a`

The file has no `export`.
Every Rust test in an inline module or `tests/` gets a TS twin with the same cases.
Run only your own tests while porting.

## Exports for other modules

Export every Rust `pub` item used by another crate from `server/src/modules/<id>/index.ts`, using camelCase names.
For example, `omz_notify::send` becomes `send`.
Import other modules by their exported names before those modules exist.
Integration owns missing exports. Do not edit another thread's files to add them.
