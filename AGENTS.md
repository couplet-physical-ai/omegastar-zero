# Guide for agents

Coding agents and people follow the same rules here. Read this file before you change code, and [RUST-RULES.md](RUST-RULES.md) before you change the Rust in `app/src-tauri` or `crates/omz-profile`.

## The gate

Run the checks before you say a change is done, and paste their last lines in your summary.

```sh
(cd server && bun install --frozen-lockfile) && (cd app && bun install --frozen-lockfile) && (cd tests/parity && bun install --frozen-lockfile)
cd server && bun run typecheck && bun run lint && bun run test && bun run build
cd app && bun run typecheck && bun run lint && bun run test && bun run build
scripts/check.sh origin/main
scripts/scrub-check.sh
```

The server is TypeScript on Bun 1.4.3 in `server/`. There, `bun run test` runs one `bun test` process per module, and `bun run test docs` runs one group. `bun run build` compiles the `omzero` binary into `dist/bin-<target>/omzero`. [server/build/README.md](server/build/README.md) has the details.

`scripts/check.sh <base>` first runs `scripts/case-check.sh`. It fails when two tracked paths differ only in letter case. The file systems of macOS and Windows ignore case. There, `import "./GoogleLock"` finds `googleLock.ts` before `GoogleLock.tsx`, and the iPhone and Mac apps stop building.

Then `scripts/check.sh` runs the ast-grep rules over the whole repository. It takes `ast-grep` from your PATH, or the same release through `bunx`. It runs nollm (on Bun when Node.js is older than 24) on every line changed since `<base>`, server and app included. It checks committed work, so commit first. Pass the branch you started from as `<base>`.

Rust gets checked only when the change touches it: `app/src-tauri`, `crates/`, `Cargo.*` or the Rust lint configs. Then `scripts/check.sh` gates the desktop and mobile shell and the `omz-profile` crate. It runs rustfmt, clippy with warnings denied, the tests and doc tests. Then cargo-machete, cargo-deny and cargo-mutants on the diff. Any `MISSED` mutant means a test does not test the code it covers. A TypeScript-only change needs no Rust toolchain. `OMZ_CHECK_RUST=1` runs the Rust part anyway.

Database tests read `OMZ_TEST_DATABASE_URL`, a connection string for a native PostgreSQL server whose user may create databases. Each test creates a database of its own and drops it at the end. When the variable is unset, those tests return early and write `skipped:` on stderr. The tests `create-module` writes fail instead under `OMZ_GATE=1`. Never run PostgreSQL in a container.

`bun run test` in `server/` also runs the parity suite in `tests/parity`, whose own dependencies the first line above installs.

In `app/`, `bun run build` and `bun run test` need Node.js 22 or newer. With an older Node.js, run them as `bun --bun run build` and `bun --bun run test`. `scripts/scrub-check.sh` reads every tracked file and takes about two minutes. nollm also judges where comment lines break, so end each comment line with a sentence or a clause.

## Rules

- Give each file a name that differs from its neighbours by more than letter case. On macOS an import without its extension finds whichever file comes first.
- TypeScript is strict. Every import names its `.ts` file, and every dependency in `server/package.json` is pinned to an exact version. Never edit `bun.lock` by hand.
- Use a maintained library or a Bun, Node or Web API built-in before you write a parser, codec or protocol of your own.
- [RUST-RULES.md](RUST-RULES.md) is binding for `app/src-tauri`, its plugins and `crates/omz-profile`. Leave `[lints]`, `clippy.toml`, `sgconfig.yml`, `.ast-grep/`, `server/.oxlintrc.json`, `app/.oxlintrc.json` and `scripts/check.sh` as they are. In Rust, use `#[expect(lint, reason = "…")]` on the smallest item, never `#[allow]`.
- Keep the code free of any company, product, host name, account id or person tied to a particular organization. `scripts/scrub-check.sh` fails on a hashed denylist.
- Sign off every commit with `git commit -s`. Keep commits small and rebase onto `main` before you push.
- Each worker owns its own paths. Shared files take one-line additions only: `dependencies` in `server/package.json`, `server/src/server/modules.ts`, `app/src/modules/registry.ts` and the migration range table below.
- Every entity a person can create must be deletable (UI, CLI, MCP) unless explicitly immutable.
- Server code throws `OmzError` and never builds an error body by hand. Tests sit next to the code as `*.test.ts`.

## Layout

| Path | Contents |
|------|----------|
| `server/src/core` | Config, application state, database pool and migrations, errors, the request actor, pagination, audit log, settings, ids, timestamps and the module contract. |
| `server/src/modules/<id>` | One directory per module. Each `index.ts` exports `spec(): ModuleSpec` and everything other modules may import. |
| `server/src/lib` | Code several modules share that is no module: the document model, the profile file, the K3s runtime and updates. |
| `server/src/server` | Composes the router from every module, adds auth, health, the module registry API, the web app and TLS. |
| `server/src/cli` | The `omzero` client and installer commands. `server/src/main.ts` is the entry point, with `serve`. |
| `server/build` | Compiles and packs `omzero` for every release target. |
| `app/` | Tauri 2 and React 19 app. Module pages live in `app/src/modules/<id>/`. The Rust shell is `app/src-tauri`. |
| `crates/omz-profile` | The Rust profile file, pairing codes and pinned HTTPS that the Tauri shell uses. |
| `contract/` | Wire contracts shared by the app, the CLI and the server. |
| `packages/` | The npm installer, install TUI, plugin SDK and module scaffolder. |
| `docs/` | The documentation site. |

## Contracts

The wire formats live in [contract/](contract): the [pairing code](contract/pairing.md), the [profile file](contract/profile.md), the [setup and health API](contract/setup-api.md), the [error shape](contract/errors.md), [mentions](contract/mentions.md), [invite links and emails](contract/people.md) and the [sidebar layout](contract/ui.md). Change a contract in the same pull request as the code that implements it.

Server code imports its foundation from `server/src/core/index.ts`:

- `AppState` is shared by every handler. It gives `config()`, `db()` which throws `503 not_ready` before setup, `http()`, `modules()`, `module(id)`, `mode()`, `membership(person)` and `attachDb(db)`. Call `db()` inside a handler, never when a module loads.
- `OmzError` turns into the JSON error body. A handler that checks body fields throws `OmzError.field(code, field, message)` (or `OmzError.invalid(code, message, fields)` for several), so `error.fields` names the field and the app shows the message on it. `badRequest`, `notFound`, `conflict` and `domain(status, code, message, hint)` cover the rest.
- `actorOf(c)` gives the caller. Call `actor.require("people:write")` before acting. Admins hold every permission.
- `jsonBody(c, schema)`, `queryParams(c, schema)`, `pathParam` and `pathUuid` read a request with zod and answer bad input the same way in every module.
- An `Authenticator` is the function the server runs on every request to find the `Actor`. Identity's `authenticator()` replaces `setupAuthenticator` once setup is done (`server/src/server/router.ts`).
- `ListQuery` and `Page` implement keyset pagination. Fetch `query.fetch()` rows ordered by your key, then answer `Page.fromRows(rows, query, (row) => key)`.
- `audit.record(tx, actor, action, target, data)` appends to the audit log. Pass the transaction that made the change.
- `settings.get` and `settings.set` store JSON values by key.
- `newId()` makes a version 7 uuid, and `requireV7(id)` checks one a client sent.
- `timestamptz` values arrive as text with microseconds. Send them on as they are, never through `Date`.

## Database

- SQL is text with `$1`, `$2` binds through `sql.unsafe(text, params)`. Never paste a value into the text. Wrap changes in `db.sql.begin(async (tx) => …)`.
- Every table lives in the `omz` schema. Write names in full, as in `omz.people_teams`, and start table names with the module id.
- Each module keeps its migrations in `server/src/modules/<id>/migrations/<version>_<name>.sql` (core's in `server/src/core/migrations/`), imported as text in `migrations/index.ts` so the binary embeds them. The versions stay inside the module's range, and one table, `omz._sqlx_migrations`, tracks them all with a checksum of each file. Add a new migration instead of editing one that may have run.

| Range | Owner |
|-------|-------|
| 1000 to 1999 | `core` |
| 2000 to 2999 | `platform` |
| 3000 to 3999 | `identity` (module id `access`) |
| 4000 to 4999 | `people` |
| 5000 to 5999 | `connections` |
| 6000 to 6999 | `vault` (module id `passwords`) |
| 7000 to 7999 | `chat` |
| 8000 to 8999 | `docs` |
| 9000 to 9999 | `setup` |
| 10000 to 10999 | `notify` |
| 11000 to 11999 | `services` |
| 12000 to 12999 | `tasks` |
| 13000 to 13999 | `erp` |
| 14000 to 14999 | `meet` |
| 15000 to 15999 | `proxmox` |
| 16000 to 16999 | `ui` |
| 17000 to 17999 | `sign` |
| 18000 to 18999 | `drive` |
| 19000 to 19999 | `expenses` |
| 20000 to 29999 | Added modules, in blocks of 1000. Claim the next free block by adding a row to this table. |

## Add a module

A compiled-in module is TypeScript in `server/src/modules/<id>/`. The steps below add one with the id `inventory`; replace the id and the name with your own. `node packages/create-module/bin/create-module.mjs inventory --kind server` does all of them, and the full guide is [docs/build/server.md](docs/build/server.md).

1. Create `server/src/modules/inventory/` with `index.ts`, `routes.ts`, `model.ts`, `openapi.ts`, `migrations/` and `inventory.test.ts`.
2. Write `index.ts` around one function:

   ```ts
   import type { ModuleSpec } from "../../core/index.ts";
   import { MIGRATOR } from "./migrations/index.ts";
   import { openapi } from "./openapi.ts";
   import { routes } from "./routes.ts";

   export function spec(): ModuleSpec {
     return {
       id: "inventory",
       name: "Inventory",
       defaultEnabled: true,
       migrations: MIGRATOR,
       routes,
       openapi,
     };
   }
   ```

   `routes(state)` returns a `Hono<OmzEnv>` serving `/api/v1/inventory`. `openapi.ts` describes every route from the zod schemas of `model.ts`, with `operationId: "inventory.<verb>"`; its operations become MCP tools and `omzero inventory …` commands automatically. Name permissions `inventory:read`, `inventory:write` and `inventory:admin`.
3. Register the module with one line in each part of `server/src/server/modules.ts`: `import { spec as inventorySpec } from "../modules/inventory/index.ts";` with the imports, and `inventorySpec(),` in the list in `all()`.
4. Claim a migration block with a row in the table above, such as 20000 to 20999 for `inventory`. Put migrations in `server/src/modules/inventory/migrations/20000_inventory.sql` and onward, with tables named `omz.inventory_…`, and import each file in `migrations/index.ts` with `with { type: "text" }`.
5. Add the page in `app/src/modules/inventory/index.tsx` with a default export, then add one line to `app/src/modules/registry.ts`:

   ```ts
   { id: "inventory", name: "Inventory", path: "/inventory", page: lazy(() => import("./inventory")) },
   ```

6. Test it with `TempDb`, `testState` and `moduleApp` from `server/src/core/testing.ts`: `cd server && bun run typecheck && bun run test inventory && bun run lint`. Then run the gate.
