# Parity kit

Golden artifacts were captured from the Rust server and CLI at v0.2.5 (`61a8e5f`). A checker diffs a running TypeScript server, its CLI, and its MCP server against them.

BEHAVIOUR is binding. It covers stored data, bytes returned on success, status codes and exit codes, error codes and field names, accepted and rejected inputs, and the full OpenAPI and MCP documents. Prose is included, such as summaries, descriptions, and tool descriptions. That text is ours, agents read it, and the CLI generates commands from it. Parity also covers MCP JSON-RPC behaviour: whether a frame gets an answer, its result and error code, the id echoed back as exact JSON text, and the bridge's exit code. Any difference fails the check.

WORDING is informational. CLI stderr and error-message strings, JSON-RPC error messages and tool-error texts, `hint:` lines, and the CLI's own help layout may follow the library that produces them. Such changes go in the release notes. The checker lists them in a separate WORDING section. It does not fail on them unless `--strict-wording` is given. In `errors.json`, the code and status are binding, while the message text is wording.

The CLI checker judges each case by kind. Every case compares the exit code. Successful cases compare normalized stdout byte for byte. A `version--` case compares stdout.

A help case compares its surface. Every subcommand, option, and positional argument listed in the golden must appear.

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
| `mcp-frames/` | JSON-RPC frames replayed against `omzero mcp` (stdio) and `POST /mcp` (HTTP), with every answer v0.2.5 gave: 16 scenarios, 157 frames (ids `0`, strings, `15.5`, `1.0`, above 2^53, `null`; batches, notifications, client responses, unparseable and blank lines, a last line without newline, invalid UTF-8, TLS pin and credential variants, HTTP methods and headers). Format, normalization and recorded behaviour: `golden/mcp-frames/README.md`. |
| `cli/index.json`, `cli/*.out`, `cli/*.err` | `omzero` invocations: every `--help`, the generated module commands, and the common error cases, with exit code, stdout and stderr. |
| `migrations.json` | Every migration: owner crate, version, description (as sqlx derives it), file name, SHA-384 of the file bytes. |
| `migrations-added.json` | Migrations v0.3.0 adds on top of v0.2.5, each pinned like a golden migration, with its reason and commit: core `1001_audit_xact.sql` and services `11001_services_events_position.sql` (audit commit-order fix). A missing file is fine. A present file or applied row must match its entry. |
| `mcp-frames/accepted.json` | Replies v0.3.0 changes on purpose. Each entry is pinned with its reason. The checker appends the listed items to the recorded reply before it compares. The one entry: the admin's `whoami` permissions gain `x.parity-sample:read/write/admin`, because config API permissions are grantable. |
| `docs-bodies.json` | 816 requests recorded from a live v0.2.5: 34 malformed or mistyped JSON bodies sent to each of the 24 docs routes that read a JSON body, with the status and error code of each answer. `--live` replays it last, and `--docs-bodies <base url>` replays it alone. |
| `http-edges.json` | 1389 request edge cases recorded from a live v0.2.5 for the release-note audit rows A1-A4, A10, A12, A13, A19, A21, A22 and A23. They cover JSON bodies on four docs routes, the docs ops fixture rows, multipart corpus bodies on two upload routes, `/mcp` Accept forms, and web app paths, ranges and content types. Status, error code and the named headers are compared. A21 (HEAD with a NUL byte in the path) is an accepted difference. `--live` replays it last; the web cases need `--web-dir`. |
| `routes.json`, `layers.json` | Every route the daemon mounts, API and non-API, on every listener, from the code; and the middleware layers in application order. |
| `errors.json` | Every error code string the server can return, with its HTTP status. |
| `runtime.json` | `server.toml` keys, `OMZ_*` environment variables, files and directories read or written (with modes), cookies and response headers. |

The OpenAPI and MCP goldens normalize only the version from `0.2.5` to `<version>`. See `golden/NORMALIZE.md`. The CLI golden also normalizes scratch paths, server URL, fingerprint, API key, ids, timestamps, and a few live values. See `golden/cli/README.md`.

The served document merges component schemas first-wins in module order, as the utoipa method `OpenApi::merge` does. 19 names collide across modules, including `Status`, `Person`, and `Task`. The earlier module's definition is the one served. v0.2.5 also has dangling `$ref`s: `DeleteMode`, `Encoding`, and `Kind` in sign's own fragment. A port must keep them.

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

Exit code 0 means there is no BEHAVIOUR error; warnings and WORDING differences are allowed. Exit code 1 means a BEHAVIOUR error or a check that could not run. Exit code 2 means a usage error. `--strict-wording` (alias `--strict-text`) also fails on WORDING. This restores the old byte-for-byte CLI comparison. See `bun tests/parity/check.ts --help` for authentication and TLS options.

## Validation

Validation ran against the real v0.2.5 server and CLI. The CLI was a debug build of `61a8e5f`, with the config API and service module installed and an admin profile.

`--live` with `--cli` and `--mcp "omzero mcp"` matched with 0 differences. OpenAPI had 455 operations. MCP had 458 tools over HTTP and stdio. The CLI matched all 1065 of 1065 cases. `--migrations crates` and `--migrations-db` on that server's database matched too.

`--mcp-frames` with `omzero mcp` and with `/mcp` matched with 0 differences. It covered 11 stdio scenarios and 72 replies, plus 5 HTTP scenarios and 44 replies. `bun test tests/parity` runs the checker's own tests. First run `cd tests/parity && bun install`.
