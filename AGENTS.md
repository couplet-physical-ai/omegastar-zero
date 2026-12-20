# Guide for agents

Coding agents and people follow the same rules here. Read this file and [RUST-RULES.md](RUST-RULES.md) before you change code.

## The gate

Run the checks before you say a change is done, and paste their last lines in your summary.

```sh
scripts/check.sh origin/main
scripts/scrub-check.sh
cd app && bun run typecheck && bun run lint && bun run test && bun run build
```

`scripts/check.sh <base>` runs rustfmt, clippy with warnings denied, the ast-grep rules, nollm on the lines changed since `<base>`, the tests, doc tests, cargo-machete, cargo-deny and cargo-mutants on the diff. It checks committed work, so commit first. Any `MISSED` mutant means a test does not test the code it covers.

Database tests read `OMZ_TEST_DATABASE_URL`, a connection string for a native PostgreSQL server whose user may create databases. Each test creates a database of its own and drops it at the end. When the variable is unset, those tests return early. Never run PostgreSQL in a container.

## Rules

- [RUST-RULES.md](RUST-RULES.md) is binding for every Rust crate, including `crates/omzero` and `app/src-tauri`.
- Leave `[lints]`, `clippy.toml`, `sgconfig.yml`, `.ast-grep/` and `scripts/check.sh` as they are. Use `#[expect(lint, reason = "…")]` on the smallest item, never `#[allow]`.
- Keep the code free of any company, product, host name, account id or person tied to a particular organization. `scripts/scrub-check.sh` fails on a hashed denylist.
- Sign off every commit with `git commit -s`. Keep commits small and rebase onto `main` before you push.
- Each worker owns its own paths. Shared files take one-line additions only: `[workspace.dependencies]` in `Cargo.toml`, `crates/omz-server/src/modules.rs`, `crates/omz-server/Cargo.toml` and `app/src/modules/registry.ts`.
- Every entity a person can create must be deletable (UI, CLI, MCP) unless explicitly immutable.
- Command handlers in `omzero` use `anyhow`. Libraries use `thiserror` enums with named fields.
- Tests in a crate's `tests/` directory sit inside `#[cfg(test)] mod tests { … }`, which the lints require.

## Layout

| Path | Contents |
|------|----------|
| `crates/omz-core` | Config, application state, database pool and migrations, errors, the request actor, pagination, audit log, settings and the module contract. |
| `crates/omz-<module>` | One crate per module. Each exports `pub fn spec() -> ModuleSpec`. |
| `crates/omz-server` | Composes the router from every module, adds auth, health, the module registry API, the web app and TLS. |
| `crates/omzero` | The `omzero` binary: `serve` plus the client and installer commands. |
| `app/` | Tauri 2 and React 19 app. Module pages live in `app/src/modules/<id>/`. |
| `contract/` | Wire contracts shared by the app, the CLI and the server. |
| `packages/` | The npm installer, install TUI, plugin SDK and module scaffolder. |
| `docs/` | The documentation site. |

## Contracts

The wire formats live in [contract/](contract): the [pairing code](contract/pairing.md), the [profile file](contract/profile.md), the [setup and health API](contract/setup-api.md), the [error shape](contract/errors.md), [mentions](contract/mentions.md), [invite links and emails](contract/people.md) and the [sidebar layout](contract/ui.md). Change a contract in the same pull request as the code that implements it.

Server code builds on `omz-core`:

- `AppState` is shared by every handler. It gives `config()`, `db()` which fails with `Error::NotReady` before setup, `http()`, `modules()`, `module(id)`, `mode()` and `attach_db(db)`.
- `Error` turns into the JSON error body. Return `omz_core::Result<T>` from handlers and use `Error::Domain` for a module's own codes.
- A handler that checks body fields returns `Error::field(code, field, message)` (or `Error::Invalid` for several), so `error.fields` names the field and the app shows the message on it.
- `Actor` is an extractor. Call `actor.require("people:write")?` before acting. Admins hold every permission.
- `Authenticator` is the function the server runs on every request to find the `Actor`. Identity replaces the default `setup_authenticator` in `crates/omz-server/src/lib.rs`.
- `ListQuery` and `Page<T>` implement keyset pagination. Fetch `query.fetch()` rows ordered by your key, then call `Page::from_rows(rows, &query, |row| key)`.
- `audit::record(conn, &actor, action, target, &data)` appends to the audit log. Pass the transaction that made the change.
- `settings::get` and `settings::set` store JSON values by key.
- `ids::require_v7` checks client-supplied ids, and `omz_core::id_type!(pub PersonId)` declares an id newtype.
- `crypto::crypto_provider()` is the rustls provider for every TLS client and server.

## Database

- Use runtime-checked queries only: `sqlx::query`, `sqlx::query_as::<_, T>` and `sqlx::query_scalar`. The build has no database, so the `query!` macros are off limits.
- SQL is a string literal with bind parameters. A query built at runtime needs `sqlx::AssertSqlSafe`, after you have checked every piece of it.
- Every table lives in the `omz` schema. Write names in full, as in `omz.people_teams`, and start table names with the module id.
- Each crate embeds its migrations from `crates/<crate>/migrations/<version>_<name>.sql`. The versions stay inside the crate's range, and one table tracks them all. Add a new migration instead of editing one that may have run.

| Range | Owner |
|-------|-------|
| 1000 to 1999 | `omz-core` |
| 2000 to 2999 | `omz-platform` |
| 3000 to 3999 | `omz-identity` |
| 4000 to 4999 | `omz-people` |
| 5000 to 5999 | `omz-connections` |
| 6000 to 6999 | `omz-vault` |
| 7000 to 7999 | `omz-chat` |
| 8000 to 8999 | `omz-docs` |
| 9000 to 9999 | `omz-setup` |
| 10000 to 10999 | `omz-notify` |
| 11000 to 11999 | `omz-services` |
| 12000 to 12999 | `omz-tasks` |
| 13000 to 13999 | `omz-erp` |
| 14000 to 14999 | `omz-meet` |
| 15000 to 15999 | `omz-proxmox` |
| 16000 to 16999 | `omz-ui` |
| 17000 to 17999 | `omz-sign` |
| 18000 to 19999 | Added modules, in blocks of 1000. Claim the next free block by adding a row to this table. |

## Add a module

A compiled-in module is TypeScript in `server/src/modules/<id>/`. The steps below add one with the id `inventory`; replace the id and the name with your own. `node packages/create-module/bin/create-module.mjs inventory --kind server` does all of them, and the full guide is `docs/build/server.md`.

1. Create `server/src/modules/inventory/` with `index.ts`, `routes.ts`, `openapi.json`, `migrations/` and `inventory.test.ts`. Import the foundation from `../../core/index.ts`, with the `.ts` extension on every import.
2. Write `index.ts` around one function:

   ```ts
   import type { ModuleSpec, OpenApi } from "../../core/index.ts";
   import { MIGRATOR } from "./migrations/index.ts";
   import doc from "./openapi.json" with { type: "json" };
   import { routes } from "./routes.ts";

   export function spec(): ModuleSpec {
     return {
       id: "inventory",
       name: "Inventory",
       defaultEnabled: true,
       migrations: MIGRATOR,
       routes,
       openapi: () => structuredClone(doc) as OpenApi,
     };
   }
   ```

   `routes(state)` returns a `Hono<OmzEnv>` serving `/api/v1/inventory`. Handlers check `actorOf(c).require("inventory:read")` first, read requests with `jsonBody`, `queryParams` and `pathUuid`, page lists with `ListQuery` and `Page`, record changes with `audit.record` in the same transaction, and throw `OmzError`. Describe every route in `openapi.json` with `"operationId": "inventory.<verb>"`; its operations become MCP tools and `omzero inventory …` commands automatically. Name permissions `inventory:read`, `inventory:write` and `inventory:admin`.
3. Register the module with one line in each part of `server/src/server/modules.ts`: `import { spec as inventorySpec } from "../modules/inventory/index.ts";` with the imports, and `inventorySpec(),` in the list in `all()`.
4. Claim a migration block with a row in the table above, such as 18000 to 18999 for `inventory`. Put migrations in `server/src/modules/inventory/migrations/18000_inventory.sql` and onward, with tables named `omz.inventory_…`, and import each file in `migrations/index.ts` with `with { type: "text" }`.
5. Add the page in `app/src/modules/inventory/index.tsx` with a default export, then add one line to `app/src/modules/registry.ts`:

   ```ts
   { id: "inventory", name: "Inventory", path: "/inventory", page: lazy(() => import("./inventory")) },
   ```

6. Test it with `TempDb`, `testState` and `moduleApp` from `server/src/core/testing.ts`: `cd server && bun run typecheck && bun test src/modules/inventory && bun run lint`. Then run the gate.
