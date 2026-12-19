# Parity kit

Golden artifacts captured from the Rust server and CLI at v0.2.5 (`61a8e5f`), and a checker that diffs a
running TypeScript server, its CLI and its MCP server against them. The rewrite must change nothing a client
can see, so every difference the checker prints is a bug unless this file lists it as expected.

## Golden files (`golden/`)

| File | Contents |
|------|----------|
| `openapi.json` | `/api/openapi.json` as v0.2.5 serves it with every built-in module enabled, the database up, one config API (`parity-sample`) and one service module (`hello`, from `examples/hello-service`) installed. Keys sorted, 2-space indent. |
| `openapi-static.json` | The same document with no config API and no service module installed: only the built-in modules' static operations. |
| `openapi-config-api.json`, `config-api-types.ts` | `GET /api/v1/platform/apis/parity-sample/openapi.json` and `…/types.ts` for the sample config API. |
| `config-api-sample.json` | The request body that created the sample config API, so a TS server can be put in the same state. |
| `mcp-tools.json` | `initialize` result and `tools/list` (name, description, input schema, annotations) from `/mcp` over HTTP and from `omzero mcp` over stdio, as an admin, in the same server state as `openapi.json`. |
| `cli/index.json`, `cli/*.out`, `cli/*.err` | `omzero` invocations: every `--help`, the generated module commands, and the common error cases, with exit code, stdout and stderr. |
| `migrations.json` | Every migration: owner crate, version, description (as sqlx derives it), file name, SHA-384 of the file bytes. |
| `routes.json` | Every route the daemon mounts, API and non-API, from the code. |
| `errors.json` | Every error code string the server can return, with its HTTP status. |
| `runtime.json` | `server.toml` keys, `OMZ_*` environment variables, files and directories read or written (with modes), cookies and response headers. |

Volatile values are normalized in the golden files and by the checker: the version (`0.2.5` → `<version>`),
hostnames, ports, fingerprints, ids, timestamps and temporary paths. Each normalization is listed in
`golden/NORMALIZE.md`.

## Checker

```sh
bun tests/parity/check.ts --openapi <file|url> [--module <id>]   # OpenAPI diff, optionally one module's slice
bun tests/parity/check.ts --mcp <url|"cmd args…">                 # MCP initialize + tools/list
bun tests/parity/check.ts --cli <path to omzero>                  # CLI help, exit codes and errors
bun tests/parity/check.ts --migrations <dir>                      # migration files: names and SHA-384
bun tests/parity/check.ts --live <base url>                       # all of the above against a running server
```

Exit code 0 when everything matches, 1 on any mismatch (a readable diff is printed), 2 on usage errors.
See `bun tests/parity/check.ts --help` for authentication and TLS options.
