# Server module

A server module is a directory of TypeScript in `server/src/modules/` that the server builds in. It owns its routes under `/api/v1/<id>`, its tables in the `omz` schema, its permissions `<id>:read|write|admin`, and usually a page in the app. Its OpenAPI document turns every operation into an MCP tool and an `omzero` command the day it merges, with no extra code.

Choose a server module when the logic belongs inside the server. It shares a transaction with the server's own tables.
It can call other modules directly or run background work in the daemon. It ships with every install.
For records with fields and rules, a [config API](config-api.md) needs no code.
For a screen, write a [plugin](plugin.md). Use a [service module](service.md) for an app with its own stack or language.

This guide adds a module with the id `inventory`. Use your own id: 2 to 30 lowercase letters and digits.

## 0. Scaffold it

From the root of a checkout:

```sh
node packages/create-module/bin/create-module.mjs inventory --kind server
```

```text
created server/src/modules/inventory/inventory.test.ts
created server/src/modules/inventory/index.ts
created server/src/modules/inventory/migrations/18000_inventory.sql
created server/src/modules/inventory/migrations/index.ts
created server/src/modules/inventory/model.ts
created server/src/modules/inventory/openapi.ts
created server/src/modules/inventory/routes.ts
created app/src/modules/inventory/index.tsx
edited  server/src/server/modules.ts: import { spec as inventorySpec } from "../modules/inventory/index.ts";
edited  server/src/server/modules.ts: inventorySpec(),
edited  app/src/modules/registry.ts: { id: "inventory", name: "Inventory", path: "/inventory", page: lazy(() => import("./inventory")) },
edited  AGENTS.md: | 18000 to 18999 | `inventory` |
```

The result typechecks, passes the linter, and has tests that pass against a real database. It is a small "items" API (a title and a done flag) for you to replace with your own records. The sections below explain each piece, so you can also do it by hand.

`--no-edit` prints the four one-line registrations instead of making them, and `--block 19000` picks the migration block.

## 1. The layout

```text
server/src/modules/inventory/
  index.ts                     spec() and everything other modules may import
  routes.ts                    the Hono router and its handlers
  model.ts                     the records and request bodies, as TypeScript types and zod schemas
  openapi.ts                   every operation, generated from zod, for /api/openapi.json, MCP and the CLI
  migrations/18000_inventory.sql
  migrations/index.ts          embeds the SQL files in the binary
  inventory.test.ts            tests, next to the code
```

Other modules import from `index.ts` only. Import the server's foundation from `../../core/index.ts`, and use the `.ts` extension in every import.

## 2. The ModuleSpec

`index.ts` exports one function that returns the module's `ModuleSpec`:

```ts
import type { ModuleSpec } from "../../core/index.ts";
import { MIGRATOR } from "./migrations/index.ts";
import { openapi } from "./openapi.ts";
import { routes } from "./routes.ts";

export const ID = "inventory";

export function spec(): ModuleSpec {
  return {
    id: ID,
    name: "Inventory",
    defaultEnabled: true,
    migrations: MIGRATOR,
    routes,
    openapi,
  };
}
```

| Field | Meaning |
|-------|---------|
| `id` | Stable id: the permission prefix, the URL segment and the key in **Settings → Modules**. |
| `name` | Shown in the app. |
| `defaultEnabled` | Whether a new server starts with the module on. |
| `migrations` | The module's embedded migrations, or `null`. |
| `routes` | Builds the module's Hono router from the shared `AppState`. |
| `openapi` | Returns the document that describes every operation. It feeds `/api/openapi.json`, MCP and the CLI. |

The server wraps the router in a gate: while an admin has the module off, its routes answer `404 module_disabled` and its operations leave the API description.

## 3. Migrations

Each module owns a block of 1000 migration versions; the table in `AGENTS.md` lists who has which. Added modules take blocks from 10000 to 19999. The scaffolder picks the first block that neither the table nor a module's `migrations/` directory uses, and claims it with a row in the table:

```text
| 18000 to 18999 | `inventory` |
```

Migrations are plain SQL files named `<version>_<name>.sql`, with tables in the `omz` schema prefixed by the module id:

```sql
-- server/src/modules/inventory/migrations/18000_inventory.sql
CREATE TABLE omz.inventory_items (
    id uuid PRIMARY KEY,
    title text NOT NULL,
    done boolean NOT NULL DEFAULT false,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
```

`migrations/index.ts` imports each file as text, so the build embeds it in the `omzero` binary. Add one import and one entry per new file:

```ts
import m18000 from "./18000_inventory.sql" with { type: "text" };

import { Migrator } from "../../../core/index.ts";

export const MIGRATOR: Migrator = Migrator.fromFiles({ "18000_inventory.sql": m18000 });
```

The daemon runs new migrations as it starts. It records each version with a checksum of the file in `omz._sqlx_migrations`, so never edit a migration that may have run; add the next version instead.

## 4. Routes and handlers

`routes.ts` builds a Hono router. Each handler takes the request context and the shared state:

```ts
export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/inventory", (c) => list(c, state));
  app.post("/api/v1/inventory", (c) => create(c, state));
  app.get("/api/v1/inventory/:id", (c) => read(c, state));
  app.patch("/api/v1/inventory/:id", (c) => update(c, state));
  app.delete("/api/v1/inventory/:id", (c) => remove(c, state));
  return app;
}

export async function create(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  actor.require("inventory:write");
  const body = await jsonBody(c, NewItem);
  const id = requireV7(body.id);
  const title = checkedTitle(body.title);
  const item = await state.db().sql.begin(async (tx) => {
    const created = one(
      await tx.unsafe<Item[]>(
        "INSERT INTO omz.inventory_items (id, title, done, created_by) VALUES ($1, $2, $3, $4) " +
          "RETURNING id, title, done, created_by, created_at, updated_at",
        [id, title, body.done, actor.person() ?? null],
      ),
    );
    await audit.record(tx, actor, "inventory.create", `item:${created.id}`, { title: created.title });
    return created;
  });
  return c.json(item, 201);
}
```

The rules that keep modules consistent:

- Permissions: call `actorOf(c).require("inventory:read")` for reads and `inventory:write` for changes.
  Use `inventory:admin` for destructive or management operations.
  The server creates three roles for each module it lists; admin includes write, which includes read.
  Admins pass every check; **Access** grants roles to others.
  Missing permissions return `403 forbidden`; anonymous callers get `401`.
- Errors: throw `OmzError`. For a body field that fails validation, throw `OmzError.field(code, field, message)`, or `OmzError.invalid(code, message, fields)` for several. Then `error.fields` names the field, and the app's form shows the message under it. For other bad requests, use `OmzError.badRequest(code, message)` with a specific snake_case `code`. The others are `notFound(what)`, `conflict(code, message)` and `domain(status, code, message, hint)` for anything else. The server renders them in the [error shape](../api/index.md#errors).
- Database errors need no handling: a unique violation answers `409 already_exists`, a broken reference `422 invalid_reference`, anything else `500 database_error`.
- Requests: use `jsonBody(c, schema)` for the body and `queryParams(c, schema)` for the query.
  Use `pathParam` or `pathUuid` for path parameters. Every module uses consistent error statuses.
  Requests without a JSON content type get `415`. Malformed JSON or a bad id gets `400`.
  Bodies that fail the schema get `422`. Bodies above 2 MiB get `413`.
- Bodies: describe them with zod. Use `z.strictObject` so a misspelt field is an error, not a silent no-op.
- Lists: take `limit` and `cursor` with `ListQuery.fromQuery(c.req.query())`, fetch `query.fetch()` rows (one more than the limit) in key order, and answer `Page.fromRows(rows, query, (row) => row.id)`. Ids are version 7 UUIDs from `newId()`, so ordering by id orders by creation time. Check ids a client sends with `requireV7`.
- Queries: SQL text with `$1`, `$2` binds through `sql.unsafe(text, params)`, never values pasted into the text. Wrap changes in `db.sql.begin(async (tx) => …)`.
- Audit: record every change with `audit.record(tx, actor, action, target, data)` in the same transaction.
- Timestamps: `timestamptz` columns arrive as text with microseconds. Send them on as they are; never pass them through `Date`.
- State: `state.db()` throws `503 not_ready` before setup has a database. Call it inside the handler, never when the module loads.

## 5. OpenAPI: free MCP tools and CLI commands

`openapi.ts` describes every route. The document is generated from zod: the request bodies are the `model.ts` schemas that validate them, so the description cannot drift from the code. The server merges the documents of the enabled modules into `/api/openapi.json`.

Make an `OpenApiRegistry`, register the `model.ts` schemas as they are, describe the answers with zod, and declare each operation with `registerPath`:

```ts
import { z } from "zod";

import { moduleOpenApi, OpenApiRegistry, type OpenApi } from "../../core/index.ts";
import { type Item, NewItem } from "./model.ts";

const registry = new OpenApiRegistry();

// Bodies: the model.ts schemas, as they validate. `register` returns a copy that the document writes as a `$ref`.
const NewItemSchema = registry.register("NewItem", NewItem);

// Answers are TypeScript interfaces; describe them with zod, and `satisfies` keeps the two equal.
const ItemSchema = registry.register(
  "Item",
  z.object({
    id: z.uuid(),
    title: z.string(),
    done: z.boolean(),
    created_by: z.uuid().nullable().describe("The person who created it; `null` when the caller was no person."),
    created_at: z.iso.datetime(),
    updated_at: z.iso.datetime(),
  }) satisfies z.ZodType<Item>,
);

registry.registerPath({
  method: "post",
  path: "/api/v1/inventory",
  tags: ["inventory"],
  summary: "Create an item in Inventory",
  operationId: "inventory.create",
  request: { body: { content: { "application/json": { schema: NewItemSchema } }, required: true } },
  responses: {
    "201": { description: "The new item", content: { "application/json": { schema: ItemSchema } } },
    "400": { description: "invalid_title: the title is empty or longer than 200 characters" },
  },
});

/** The module's fragment of `/api/openapi.json`. */
export function openapi(): OpenApi {
  return moduleOpenApi(registry, {
    title: "inventory",
    description: "Inventory module",
    version: "0.1.0",
    tags: [{ name: "inventory", description: "Inventory items" }],
  });
}
```

Path parameters go in `request.params` and query parameters in `request.query`, both as `z.object({ … })`. Write the path as OpenAPI does (`/api/v1/inventory/{id}`), not as Hono does (`:id`). JSDoc is not part of the document: put a field's description in `.describe("…")`. Core adds `.openapi({ … })` to zod for the rest, such as `.openapi({ format: "uuid" })` on a field that is checked by hand. A file that calls `.openapi(…)` at its top level must import something from `../../core/index.ts` first, as `model.ts` does.

Follow these conventions and the operation becomes a good tool and command on its own:

| Convention | Why |
|------------|-----|
| `operationId: "<module>.<verb>"`, such as `inventory.create`, `inventory.teams_list` | The MCP tool is `inventory_create`; the CLI command is `omzero inventory create`. Underscores become dashes in the CLI. |
| `tags: ["<module>"]` | Groups the operation under its module. |
| A one-line `summary` that says what the call does | It is the tool description agents read and the help line in the CLI. |
| Bodies and answers registered with `registry.register` | They land in `components.schemas`, so agents and the CLI see the exact fields. A field's `.describe("…")` is what they read about it. |
| `params` and `query` in `request` | Path parameters become positional CLI arguments; query parameters become `--name value` options and tool arguments. |
| `z.strictObject` for bodies | The document then says `"additionalProperties": false`, so clients know a misspelt field is refused. |
| `"x-omz-read-only": true` on a `POST` that only reads | Extensions go on the operation as they are. MCP clients then treat it as safe; see [MCP](../agents/mcp.md). |

Change `openapi.ts` in the same commit as the routes. The scaffolded test reads `spec().openapi()` and fails when an operation has no route or a route has no operation.

To pin the whole document, compare it with a copy you keep next to the module, byte for byte:

```ts
import { readFileSync } from "node:fs";

import { compactJson, expectOpenApiMatchesGolden } from "../../core/openapi-testing.ts";

test("the document is the one we published", () => {
  const golden = readFileSync(new URL("./openapi.golden.json", import.meta.url), "utf8");
  expectOpenApiMatchesGolden(spec(), compactJson(golden));
});
```

It shows a readable diff first, then checks key order and number text. Write the file once from `fragmentBytes(spec().openapi())` (same import) and update it on purpose when an operation changes.

With the module registered, the new operations show up immediately:

```sh
omzero inventory create --data '{"title": "Write the guide"}'
omzero inventory list --done false
```

and an MCP client lists `inventory_list`, `inventory_create`, `inventory_get`, `inventory_update` and `inventory_delete`.

## 6. Register it

Four one-line edits, each in a shared file. The scaffolder makes them by inserting after the last line of the same shape; make them by hand if you prefer:

| File | Line |
|------|------|
| `server/src/server/modules.ts`, the imports | `import { spec as inventorySpec } from "../modules/inventory/index.ts";` |
| `server/src/server/modules.ts`, the list in `all()` | `inventorySpec(),` |
| `app/src/modules/registry.ts`, the `modules` list | `{ id: "inventory", name: "Inventory", path: "/inventory", page: lazy(() => import("./inventory")) },` |
| `AGENTS.md`, the migration range table | A row claiming `18000 to 18999` for `inventory` |

Keep each to one added line so that parallel work rebases cleanly.

## 7. The app page

`app/src/modules/inventory/index.tsx` has a default export, which the registry loads lazily. It uses the app's API client and UI kit:

```tsx
import { api } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import { PageHeader, Table } from "../../ui";

export default function InventoryPage() {
  const items = useLoad(() => api.get<ItemPage>("/api/v1/inventory", { limit: 100 }), "inventory");
  // …
}
```

Build every form with the shared form from `app/src/ui` (`useForm`, `Form`, `TextField`, `SelectField`, `PickerField`, `SecretField`, `FormDialog`, …), the same one plugins get from the [SDK](sdk.md#forms). It keeps a draft per `formKey("inventory", "edit", id)`, so a failed save or a reload never loses what was typed. Secrets are never stored. It checks `rules` on the page and shows `error.fields` on the fields. It ends a list with "Add new …" when given a `create` creator. Keep the rules in `app/src/modules/inventory/rules.ts` and name the server function they mirror in its first comment; `app/src/modules/people/` is a worked example.

The registry entry may also set `admin: true` to show the page to admins only, and `server: "<id>"` when the page belongs to a server module with another id. The sidebar hides the page while its module is off.

## 8. Test it

Tests sit next to the code as `*.test.ts` and run with `bun test`. Database tests read `OMZ_TEST_DATABASE_URL`, a native PostgreSQL server whose user may create databases. Each test creates its own database and drops it; without the variable, they return early. The helpers come from `server/src/core/testing.ts`:

```ts
const temp = await TempDb.create();
if (temp === null) return;
const state = testState([spec()], { authenticator: fixedAuthenticator(writer) });
await state.attachDb(await temp.connect());   // runs core's and the module's migrations
const app = moduleApp(state);                 // the routes behind the auth layer and the error handler
const response = await app.request("/api/v1/inventory", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ title: "First" }),
});
```

The scaffolded `inventory.test.ts` checks real behavior this way: create, list with paging, update, delete, the audit log, validation and permissions. It also checks that the operations in `openapi.ts` and the routes match.

```sh
cd server
bun run typecheck
export OMZ_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
bun test src/modules/inventory
bun run lint
```

Then run the full gate described in [Contributing](../contributing.md).
