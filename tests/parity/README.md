# Parity kit

Golden artifacts were captured from the Rust server and CLI at v0.2.5 (`61a8e5f`). A checker diffs a running TypeScript server, its CLI, and its MCP server against them.

BEHAVIOUR is binding. It covers stored data, bytes returned on success, status codes and exit codes, error codes and field names, accepted and rejected inputs, and the full OpenAPI and MCP documents. Prose is included, such as summaries, descriptions, and tool descriptions. That text is ours, agents read it, and the CLI generates commands from it. Parity also covers MCP JSON-RPC behaviour: whether a frame gets an answer, its result and error code, the id echoed back as exact JSON text, and the bridge's exit code. Any difference fails the check.

WORDING is informational. CLI stderr and error-message strings, JSON-RPC error messages and tool-error texts, `hint:` lines, and the CLI's own help layout may follow the library that produces them. Such changes go in the release notes. The checker lists them in a separate WORDING section. It does not fail on them unless `--strict-wording` is given. In `errors.json`, the code and status are binding, while the message text is wording.

The CLI checker judges each case by kind. Every case compares the exit code. Successful cases compare normalized stdout byte for byte. A `version--` case compares stdout.

A help case compares its surface. Every subcommand, option, and positional argument listed in the golden must appear.

A row that only the actual's generated module listing (`live-module--`) shows is an error, unless `added-0.3.0.json` names it.

A subcommand that only the actual's help lists is an error too, unless `added-0.3.0.json` names it. The argument library's own `help` subcommand is a warning.

An option not mentioned by the golden is an error unless it is `--help`/`-h`/`--version`/`-V`.

A failing case compares the HTTP status and code of `error: <status> <code>:` lines. It also compares the code and field names of JSON error bodies. All other text is WORDING, shown as a unified diff under `WORDING (release notes)`.

## Golden files (`golden/`)

| File | Contents |
|------|----------|
| `openapi.json` | `/api/openapi.json` as v0.2.5 serves it with every built-in module enabled, the database up, one config API (`parity-sample`) and one service module (`hello`, from `examples/hello-service`) installed. Keys sorted, 2-space indent. |
| `openapi-static.json` | The same document with no config API and no service module installed: only the built-in modules' static operations. |
| `openapi-config-api.json`, `config-api-types.ts` | `GET /api/v1/platform/apis/parity-sample/openapi.json` and `…/types.ts` for the sample config API. |
| `openapi-<id>.json`, `openapi-modules-index.json` | Each built-in module's own `(spec.openapi)()` fragment, in utoipa key order (`access` is omz-identity, `passwords` is omz-vault; `mcp` is empty), and an index with `default_enabled` and counts. |
| `openapi-default.json`, `openapi-all-static.json` | The fragments merged as `omz_mcp::openapi` merges them: only the default-enabled modules, and every module (the latter equals `openapi-static.json` structurally). |
| `version.txt` | `omzero --version` and `omzero version`. |
| `config-api-sample.json` | The request body that created the sample config API, so a TS server can be put in the same state. |
| `mcp-tools.json` | `initialize` result and `tools/list` (name, description, input schema, annotations) from `/mcp` over HTTP and from `omzero mcp` over stdio, as an admin, in the same server state as `openapi.json`. |
| `mcp-frames/` | JSON-RPC frames replayed against `omzero mcp` (stdio) and `POST /mcp` (HTTP), with every answer v0.2.5 gave: 18 scenarios, 167 frames (ids `0`, strings, `15.5`, `1.0`, above 2^53, `null`; batches, notifications, client responses, unparseable and blank lines, a last line without newline, invalid UTF-8, TLS pin and credential variants, HTTP methods and headers; keys, tasks and a docs page on the fixtures). Format, normalization and recorded behaviour: `golden/mcp-frames/README.md`. |
| `cli/index.json`, `cli/*.out`, `cli/*.err` | `omzero` invocations: every `--help`, the generated module commands, and the common error cases, with exit code, stdout and stderr. |
| `cli/fixtures.json` | The API requests that make the data some live cases and frame scenarios read: the admin's id, the project `PAR`, a task assigned to the admin, a page in the admin's space. The checker makes them once per live run and turns each captured value into `<fixture:NAME>` (`cli/README.md`, Fixtures). |
| `migrations.json` | Every migration: owner crate, version, description (as sqlx derives it), file name, SHA-384 of the file bytes. |
| `migrations-added.json` | Migrations v0.3.0 adds on top of v0.2.5, each pinned like a golden migration, with its reason and commit: core `1001_audit_xact.sql` and services `11001_services_events_position.sql` (audit commit-order fix). A missing file is fine. A present file or applied row must match its entry. |
| `mcp-frames/accepted.json` | Replies v0.3.0 changes on purpose. Each entry is pinned with its reason. The checker appends the listed items to the recorded reply before it compares. The one entry: the admin's `whoami` permissions gain `x.parity-sample:read/write/admin`, because config API permissions are grantable. |
| `added-0.3.0.json` | What v0.3.0 adds on top of v0.2.5 on purpose, one top-level key per surface (`openapi`, `mcp_tools`, `mcp_frames`, `cli`), each entry with its reason and commit. Each check accepts an addition only by name and at the place the code puts it; anything unnamed, moved or changed stays an error, and so does a named addition the actual lacks or v0.2.5 already has. `openapi`: generated from `ADDED_SINCE_V025` and `MODULES_ADDED_SINCE_V025` (`server/src/core/openapi-testing.ts`) by `bun src/core/openapi-added.ts` in `server/`, and kept equal to the code by `server/src/core/openapi-added.test.ts`. It lists, per module, the added paths with their operations (110: drive 75, expenses 22, sign NDA 11, tasks assignees 2), schemas, tags (with the tag before each), properties (the schema, the `allOf` member, and the `required` entry before each), parameters (optional, with the parameter before each) and response codes. The OpenAPI check (`--openapi`, `--live`) checks each one is there in that place, then removes it and compares the rest with the golden. A module's additions are expected only where the document holds that module's part: its paths only when the document has a path under the module's prefix (`/api/v1/tasks`), its schemas and tags likewise unless present, a property only when its schema is there, a parameter or response only when its operation is there; so the default document (tasks and docs off) expects none of theirs. Where the part is there, a missing named addition still fails. `mcp_tools`: the 110 tools generated from those operations, in served order as `{name, after}`, where `after` is the tool served just before it (`null` for the first), and the 6 added input properties of v0.2.5 tools as JSON pointers by tool name (`people_delete.receiver`, `tasks_create` and `tasks_update` `body.assignee_ids`, and `spaces.items.group` in the plugin manifest of `platform_plugins_version_add`, `services_install` and `services_update`). `--mcp` accepts exactly these, and every v0.2.5 tool must still match in name, order, description, input schema and annotations. `server/src/modules/mcp/added.test.ts` keeps the list equal to the server's catalog. `mcp_frames`: inserts the named elements into the recorded replies of `mcp-frames/`: the module rows `drive` and `expenses` in `list_modules` and `api_request GET /api/modules`, and their permissions in `whoami`. Frame 3 `tools/list` becomes the v0.2.5 list with the `mcp_tools` tools in place, compared by name and position (`--mcp` compares their definitions); without the `mcp_tools` key it stays the v0.2.5 list. Format: `mcp-frames/README.md`, "Named v0.3.0 additions". `cli`: names options (`{command, option}`: `login --api-key`, `people delete --receiver`), generated commands in a module listing (`{command, after}`: `sign nda *` after `sign info`, `tasks assignee add/remove` after `tasks admin sync`) and stdout rows (`{id, after, cases, value}`: the built-in modules `drive` after `sign` and `expenses` after `ui` in the three `api GET /api/modules` cases). `cli.properties` and `mcp_frames.properties` name response properties with pinned values (`{cases or scenarios and frames, at, values}`): `follows_owner`, `cannot_reach` and `current` of each key, `assignee_ids` of each task, `labels` of the docs page. The checker puts them into every object the pointer `at` selects in the golden answer, at their place in key order, and then compares as usual. A JSON stdout is printed back in serde_json's pretty form, and a test proves that every JSON golden prints back byte for byte. The human tables and field views of the same calls get no entry: v0.3.0 leaves the added properties out there, so they keep v0.2.5's bytes. A named CLI addition is a note "added since v0.2.5": a row must sit right after its `after` record (a JSON `items` entry, or a table row by its ID column, in the golden's own column widths), with every v0.2.5 byte of the stdout unchanged; a listing row must follow its `after` row. In help, the lines of accepted additions are left out of the WORDING diff. Commands that appear in no v0.2.5 case (`drive *`, `expenses *`) are not named under `cli`: the OpenAPI operations they are generated from are. |
| `docs-bodies.json` | 816 requests recorded from a live v0.2.5: 34 malformed or mistyped JSON bodies sent to each of the 24 docs routes that read a JSON body, with the status and error code of each answer. `--live` replays it last, and `--docs-bodies <base url>` replays it alone. |
| `http-edges.json` | 1391 request edge cases recorded from a live v0.2.5 for the release-note audit rows A1-A4, A10, A12, A13, A19, A21, A22 and A23, and two mention searches (row MENTIONS). They cover JSON bodies on four docs routes, the docs ops fixture rows, multipart corpus bodies on two upload routes, `/mcp` Accept forms, and web app paths, ranges and content types. Status, error code and the named headers are compared. A21 (HEAD with a NUL byte in the path) and MENTIONS (v0.2.5 answered 500 to a search that includes docs) are accepted differences. `--live` replays it last; the web cases need `--web-dir`. |
| `notify-apns.json` | 23 Apple push key cases of `/api/v1/notify/apns`, recorded from a live v0.2.5 in the `http-edges.json` format. Bodies are templates: `lib/apnskeys.ts` makes the keys for each run, so the file holds no key material. A success body is compared byte for byte, an error by its code and fields, and its message is WORDING. `--live` replays it after `http-edges.json`. |
| `routes.json`, `layers.json` | Every route the daemon mounts, API and non-API, on every listener, from the code; and the middleware layers in application order. |
| `errors.json` | Every error code string the server can return, with its HTTP status. |
| `runtime.json` | `server.toml` keys, `OMZ_*` environment variables, files and directories read or written (with modes), cookies and response headers. |

The OpenAPI and MCP goldens normalize only the version from `0.2.5` to `<version>`. See `golden/NORMALIZE.md`. The CLI golden also normalizes scratch paths, server URL, fingerprint, API key, ids, timestamps, and a few live values. See `golden/cli/README.md`.

The served document merges component schemas first-wins in module order, as the utoipa method `OpenApi::merge` does. 19 names collide across modules, including `Status`, `Person`, and `Task`. The earlier module's definition is the one served. v0.2.5 also has dangling `$ref`s: `DeleteMode`, `Encoding`, and `Kind` in sign's own fragment. A port must keep them.

## Adding to the product

Everything v0.2.5 had must stay as it was. A new operation, tool, command or migration passes only once it is named.

1. Name the module's OpenAPI additions in `ADDED_SINCE_V025` (`server/src/core/openapi-testing.ts`). A module new as a whole also goes into `MODULES_ADDED_SINCE_V025`. Add one line for it to `ADDED_REASONS` (`server/src/core/openapi-added.ts`).
2. Run `cd server && bun src/core/openapi-added.ts`. It rewrites the generated parts of `golden/added-0.3.0.json`.
3. Name by hand what no operation generates: an input property of a v0.2.5 tool (`mcp_tools.properties`), a CLI option or hand-written command (`cli`), a module row (`cli.rows`, `mcp_frames`), a migration (`migrations-added.json`). A response property in a recorded answer goes in `cli.properties` and `mcp_frames.properties`.
4. `server/src/core/openapi-added.test.ts` fails while the file and the code disagree. The generated parts are the `openapi` key, the MCP tools of the named operations and their CLI commands, each in the place the code serves it. The `ref` of an entry says where the change came from, for people; the checker does not read it.

## Checker

```sh
bun tests/parity/check.ts --openapi <file|url> [--module <id>] [--against static|config-api|all-static|module]
bun tests/parity/check.ts --mcp <url|"cmd args…">                 # MCP initialize + tools/list
bun tests/parity/check.ts --mcp-frames <url|"cmd args…">          # JSON-RPC frame replay, stdio or HTTP
bun tests/parity/check.ts --cli <path to omzero> [--server-profile <dir>] [--server-config <server.toml>] [--strict-wording]
bun tests/parity/check.ts --migrations <dir>                      # migration files: names, sqlx descriptions, SHA-384
bun tests/parity/check.ts --migrations-db <postgres url>           # rows of omz._sqlx_migrations
bun tests/parity/check.ts --live <base url>                       # all of the above against a running server (MCP frames over HTTP included)
```

Live runs take the server and credentials from `--server-profile <XDG_CONFIG_HOME>`. Set `OMZ_PROFILE` to an admin profile there. The `needs: server` CLI cases expect admin rights.

OpenAPI and 0.3.0: an addition passes only when `golden/added-0.3.0.json` names it, exactly, in the place the code puts it.
Paths, schemas, properties and responses go in key order.
A tag, a parameter or a `required` entry sits right after the neighbour its entry names.

An added parameter must be optional, and an added property may not be required in a schema a v0.2.5 request uses. A named addition that v0.2.5 already has is an error, as is one the document lacks. Then the additions are removed, and the rest must equal the v0.2.5 golden, including the order of its paths and tags. The section's stats say whether that rest is the golden's JSON text byte for byte. `added.test.ts` holds the negative cases that must fail.

Exit code 0 means there is no BEHAVIOUR error; warnings and WORDING differences are allowed. Exit code 1 means a BEHAVIOUR error or a check that could not run. Exit code 2 means a usage error. `--strict-wording` (alias `--strict-text`) also fails on WORDING. This restores the old byte-for-byte CLI comparison. See `bun tests/parity/check.ts --help` for authentication and TLS options.

## Validation

Validation ran against the real v0.2.5 server and CLI. The CLI was a debug build of `61a8e5f`, with the config API and service module installed and an admin profile.

`--live` with `--cli` and `--mcp "omzero mcp"` matched with 0 differences. OpenAPI had 455 operations. MCP had 458 tools over HTTP and stdio. The CLI matched all 1065 of 1065 cases. `--migrations crates` and `--migrations-db` on that server's database matched too.

`--mcp-frames` with `omzero mcp` and with `/mcp` matched with 0 differences. It covered 11 stdio scenarios and 72 replies, plus 5 HTTP scenarios and 44 replies.

The six fixture cases and the two `--added-fields` frame scenarios came later. They were recorded from a v0.2.5 release binary on a fresh server, after the fixture requests, and normalized by the checker's own rules.

`bun test tests/parity` runs the checker's own tests. First run `cd tests/parity && bun install`.
