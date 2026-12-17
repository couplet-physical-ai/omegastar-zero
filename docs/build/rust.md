# Rust module

A Rust module is a crate in `crates/` that the server compiles in. It owns its routes under `/api/v1/<id>`, its tables in the `omz` schema, its permissions `<id>:read|write|admin`, and usually a page in the app. If it describes its operations with OpenAPI, agents can use it through MCP and the CLI the day it merges, with no extra code.

This guide adds a module with the id `tasks`. Use your own id: 2 to 30 lowercase letters and digits.

## 0. Scaffold it

From the root of a checkout:

```sh
node packages/create-module/bin/create-module.mjs tasks --kind rust
```

```text
created crates/omz-tasks/Cargo.toml
created crates/omz-tasks/build.rs
created crates/omz-tasks/migrations/10000_tasks.sql
created crates/omz-tasks/src/api.rs
created crates/omz-tasks/src/lib.rs
created crates/omz-tasks/src/model.rs
created crates/omz-tasks/src/tests.rs
created app/src/modules/tasks/index.tsx
edited  Cargo.toml: omz-tasks = { path = "crates/omz-tasks" }
edited  crates/omz-server/Cargo.toml: omz-tasks.workspace = true
edited  crates/omz-server/src/modules.rs: omz_tasks::spec(),
edited  app/src/modules/registry.ts: { id: "tasks", name: "Tasks", path: "/tasks", page: lazy(() => import("./tasks")) },
edited  AGENTS.md: | 10000 to 10999 | `omz-tasks` |
```

The result builds, passes Clippy with the repository's lints, and has tests that pass against a real database. It is a small "items" API (title and done flag) for you to replace with your own records. The sections below explain each piece, so you can also do it by hand.

`--no-edit` prints the five one-line registrations instead of making them, and `--block 12000` picks the migration block.

## 1. The crate

`crates/omz-tasks/Cargo.toml` uses workspace versions and the workspace lints:

```toml
[package]
name = "omz-tasks"
version = "0.1.0"
license = "Apache-2.0"
publish = false
edition.workspace = true
rust-version.workspace = true

[dependencies]
axum.workspace = true
chrono.workspace = true
omz-core.workspace = true
serde.workspace = true
serde_json.workspace = true
sqlx.workspace = true
utoipa.workspace = true
uuid.workspace = true

[dev-dependencies]
tokio.workspace = true
tower.workspace = true

[lints]
workspace = true
```

`build.rs` makes Cargo rebuild when a migration changes:

```rust
fn main() {
    println!("cargo::rerun-if-changed=migrations");
}
```

## 2. The ModuleSpec

Each module exports one function that returns its `ModuleSpec`:

```rust
use omz_core::ModuleSpec;
use sqlx::migrate::Migrator;
use utoipa::OpenApi;

static MIGRATOR: Migrator = sqlx::migrate!("./migrations");

pub fn spec() -> ModuleSpec {
    ModuleSpec {
        id: "tasks",
        name: "Tasks",
        default_enabled: true,
        migrator: Some(&MIGRATOR),
        routes: api::routes,
        openapi: || api::ApiDoc::openapi(),
    }
}
```

| Field | Meaning |
|-------|---------|
| `id` | Stable id: the permission prefix, the URL segment and the key in **Settings → Modules**. |
| `name` | Shown in the app. |
| `default_enabled` | Whether a new server starts with the module on. |
| `migrator` | The crate's embedded migrations, or `None`. |
| `routes` | Builds the module's `axum::Router` from the shared `AppState`. |
| `openapi` | Describes every operation. It feeds `/api/openapi.json`, MCP and the CLI. |

The server wraps the router in a gate: while an admin has the module off, its routes answer `404 module_disabled` and its operations leave the API description.

## 3. Migrations

Each module owns a block of 1000 migration versions; the table in `AGENTS.md` lists who has which. Added modules take blocks from 10000 to 19999. Claim the next free one with a row in that table:

```text
| 10000 to 10999 | `omz-tasks` |
```

Migrations are plain SQL files named `<version>_<name>.sql`, with tables in the `omz` schema prefixed by the module id:

```sql
-- crates/omz-tasks/migrations/10000_tasks.sql
CREATE TABLE omz.tasks_items (
    id uuid PRIMARY KEY,
    title text NOT NULL,
    done boolean NOT NULL DEFAULT false,
    created_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
```

The daemon runs new migrations as it starts. Never edit a migration that may have run; add the next version instead.

## 4. Routes and permissions

Handlers take the shared state and the `Actor`, check a permission first, and return `omz_core::Result`:

```rust
pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/tasks", get(list).post(create))
        .route("/api/v1/tasks/{id}", get(fetch).patch(update).delete(remove))
        .with_state(state)
}

async fn create(
    State(state): State<AppState>,
    actor: Actor,
    Json(new): Json<NewItem>,
) -> Result<(StatusCode, Json<Item>)> {
    actor.require("tasks:write")?;
    let mut tx = state.db()?.pool().begin().await?;
    let item = sqlx::query_as::<_, Item>(
        "INSERT INTO omz.tasks_items (id, title, created_by) VALUES ($1, $2, $3) \
         RETURNING id, title, done, created_by, created_at, updated_at",
    )
    .bind(Uuid::now_v7())
    .bind(&new.title)
    .bind(actor.person())
    .fetch_one(&mut *tx)
    .await?;
    audit::record(&mut *tx, &actor, "tasks.create", &item.id.to_string(), &json!({"title": item.title})).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(item)))
}
```

The rules that keep modules consistent:

- Permissions: `actor.require("tasks:read")` for reads, `tasks:write` for changes, `tasks:admin` for destructive or management operations. Admins pass every check. A missing permission becomes `403 forbidden`, and an anonymous caller `401`.
- Errors: return `omz_core::Error`. For a body field that fails validation, return `Error::field(code, field, message)`, or `Error::Invalid { code, message, fields }` for several. Then `error.fields` names the field, and the app's form shows the message under it. For other bad requests, use `Error::BadRequest { code, message }` with a specific snake_case `code`. The others are `Error::NotFound { what }`, `Error::Conflict { code, message }`, and `Error::Domain { status, code, message, hint }` for anything else. The server renders them in the [error shape](../api/index.md#errors).
- Lists: take `limit` and `cursor` with `omz_core::ListQuery`, fetch `query.fetch()` rows (one more than the limit), and build the answer with `Page::from_rows(rows, &query, |row| row.id)`. Ids are version 7 UUIDs, so ordering by id orders by creation time.
- Queries: runtime-checked `sqlx::query` and `query_as` only, with bound parameters. The build has no database, so the `query!` macros are not used.
- Audit: record every change with `omz_core::audit::record` in the same transaction.
- State: `state.db()?` fails with `503 not_ready` before setup has a database; never unwrap it.

## 5. OpenAPI: free MCP tools and CLI commands

Describe each handler with `#[utoipa::path]` and collect them in one `#[derive(OpenApi)]`:

```rust
#[derive(OpenApi)]
#[openapi(
    paths(list, create, fetch, update, remove),
    components(schemas(Item, ItemPage, NewItem, ItemPatch)),
    tags((name = "tasks", description = "Tasks items"))
)]
pub(crate) struct ApiDoc;

#[utoipa::path(
    post,
    path = "/api/v1/tasks",
    operation_id = "tasks.create",
    tag = "tasks",
    summary = "Create a Tasks item",
    request_body = NewItem,
    responses((status = 201, description = "The new item", body = Item))
)]
async fn create(/* … */) { /* … */ }
```

Follow these conventions and the operation becomes a good tool and command on its own:

| Convention | Why |
|------------|-----|
| `operation_id = "<module>.<verb>"`, such as `tasks.create`, `tasks.teams_list` | The MCP tool is `tasks_create`; the CLI command is `omzero tasks create`. Underscores become dashes in the CLI. |
| `tag = "<module>"` | Groups the operation under its module. |
| A one-line `summary` that says what the call does | It is the tool description agents read and the help line in the CLI. |
| Typed `request_body` and `responses` with `ToSchema` types | Agents and the CLI see the exact fields. Doc comments on fields become their descriptions. |
| `params(...)` for path and query parameters, `IntoParams` for query structs | Path parameters become positional CLI arguments; query parameters become `--name value` options and tool arguments. |
| `#[serde(deny_unknown_fields)]` on request bodies | A misspelt field is an error, not a silent no-op. |

With the spec registered, the new operations show up immediately:

```sh
omzero tasks create --data '{"title": "Write the guide"}'
omzero tasks list --done false
```

and an MCP client lists `tasks_list`, `tasks_create`, `tasks_get`, `tasks_update` and `tasks_delete`.

## 6. Register it

Five one-line edits, each in a shared file. The scaffolder makes them by inserting after the last line of the same shape; make them by hand if you prefer:

| File | Line |
|------|------|
| `Cargo.toml`, `[workspace.dependencies]` | `omz-tasks = { path = "crates/omz-tasks" }` |
| `crates/omz-server/Cargo.toml`, `[dependencies]` | `omz-tasks.workspace = true` |
| `crates/omz-server/src/modules.rs`, the list in `all()` | `omz_tasks::spec(),` |
| `app/src/modules/registry.ts`, the `modules` list | `{ id: "tasks", name: "Tasks", path: "/tasks", page: lazy(() => import("./tasks")) },` |
| `AGENTS.md`, the migration range table | A row claiming `10000 to 10999` for `omz-tasks` |

Keep each to one added line so that parallel work rebases cleanly.

## 7. The app page

`app/src/modules/tasks/index.tsx` has a default export, which the registry loads lazily. It uses the app's API client and UI kit:

```tsx
import { api } from "../../api/client";
import { useLoad } from "../../shell/useLoad";
import { PageHeader, Table } from "../../ui";

export default function TasksPage() {
  const items = useLoad(() => api.get<ItemPage>("/api/v1/tasks", { limit: 100 }), "tasks");
  // …
}
```

Build every form with the shared form from `app/src/ui` (`useForm`, `Form`, `TextField`, `SelectField`, `PickerField`, `SecretField`, `FormDialog`, …), the same one plugins get from the [SDK](sdk.md#forms). It keeps a draft per `formKey("tasks", "edit", id)`, so a failed save or a reload never loses what was typed. Secrets are never stored. It checks `rules` on the page and shows `error.fields` on the fields. It ends a list with "Add new …" when given a `create` creator. Keep the rules in `app/src/modules/tasks/rules.ts` and name the Rust function they mirror in its first comment; `app/src/modules/people/` is a worked example, with a test that reads the Rust limits.

The registry entry may also set `admin: true` to show the page to admins only, and `server: "<id>"` when the page belongs to a server module with another id. The sidebar hides the page while its module is off.

## 8. Test it

Database tests read `OMZ_TEST_DATABASE_URL`, a native PostgreSQL server whose user may create databases. Each test creates its own database and drops it; without the variable, they return early. The scaffolded `src/tests.rs` builds the module's router on a fresh database, inserts the `Actor` into each request, and checks real behavior: create, list with paging, update, delete, validation and permissions.

```sh
export OMZ_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
cargo nextest run -p omz-tasks
```

Then run the full gate described in [Contributing](../contributing.md):

```sh
scripts/check.sh origin/main
scripts/scrub-check.sh
cd app && bun run typecheck && bun run lint && bun run test && bun run build
```

`scripts/check.sh` includes `cargo mutants` on your diff; every surviving mutant points at a line no test checks.
