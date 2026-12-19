# How the live golden files were captured and normalized

This covers `openapi.json`, `openapi-static.json`, `openapi-config-api.json`, `config-api-types.ts`,
`config-api-sample.json` and `mcp-tools.json`. They come from a running v0.2.5 server, not from the code.
The checker applies the rules below to what the TypeScript server answers, then compares.

## The server

- `omzero serve` from a debug build of commit `61a8e5f` (`cargo build -p omzero`, `omzero version` prints
  `omzero 0.2.5`) on Linux x86_64, with PostgreSQL 16 and a single-node K3s cluster on the same machine.
- Its own `server.toml`: `listen` on the loopback, its own `data_dir`, its own K3s `namespace`,
  `[services] internal_port`, `[bouncer]` and a new, empty database whose owner role has `CREATEROLE` and
  `CREATEDB`. No `web_dir` and no `domain`.
- Setup was finished with the `omzero setup` commands, as `tests/e2e/run.sh` does it: `setup pair <code>`,
  `setup database <dsn>`, `setup domain --skip`, `setup sso --skip`,
  `setup admin --name "Ada Example" --email admin@example.com`. Keycloak, Vaultwarden and Zulip ran on K3s and
  `/healthz` answered `{"mode": "ready", "ok": true, …}` with all three services `up`.
- Every built-in module was on, 18 in all. Three are off by default and were turned on, in this order, with
  `PATCH /api/modules/<id>` and `{"enabled": true}`: `docs`, `tasks`, `proxmox`.

## The state of each file

1. `openapi-static.json`: captured right after the modules were turned on. There was no config API and no
   service module yet. It equals `openapi-all-static.json`, the merge of every module's `spec().openapi`, once
   both are parsed.
2. Then the config API was created with `POST /api/v1/platform/apis`, with `config-api-sample.json` as the body
   (answer `201`, `.api.status == "live"`). The slug is `parity-sample`, not `parity_sample`. v0.2.5 refuses
   `parity_sample` with `400 invalid_spec`, `slug: must match ^[a-z][a-z0-9-]{0,29}$`. The records are
   at `/api/v1/x/parity-sample`, the table is `omz.x_parity_sample`, and the MCP tools are named
   `x_parity-sample_<verb>`.
3. Then the service module `hello` was installed for real. Its image was built from `examples/hello-service`
   (`bun install && bun run build`, then `buildah build -f Containerfile`) and imported into K3s's containerd.
   The install ran `omzero modules install examples/hello-service/omz-module.json`, so the manifest went inline.
   The install answered `status: "running"` with `operations: ["hello.greetings_create", "hello.greetings_list"]`
   and the detail `left out of the API description (outside /api/v1/hello or not hello.*): GET /api/v1/hello/ping`.
4. Then a member was added: `member@example.com`, role `member`, signed in with `omzero login`. People do not
   change the API description or the tool list.
5. `openapi.json`, `openapi-config-api.json`, `config-api-types.ts` and `mcp-tools.json` were captured in that
   state. `openapi.json` is `openapi-static.json` plus exactly these additions:
   - paths `/api/v1/x/parity-sample`, `…/{id}`, `…/_query`, `…/_batch` and `/api/v1/hello/greetings`
   - schemas `XParitySample`, `XParitySampleNew`, `XParitySamplePatch`, `hello.Caller`, `hello.Greeting`,
     `hello.GreetingList` and `hello.NewGreeting`
   - the tag `{"name": "hello", "description": "Hello"}`

The whole sequence ran twice from scratch, with a fresh database, namespace, data directory and profiles
each time. In the first run the database role had neither `CREATEROLE` nor `CREATEDB`, so `hello` shared the
server's role and the Tasks engine could not start. In the second it had both. `openapi.json`,
`openapi-config-api.json`, `config-api-types.ts` and `mcp-tools.json` were byte-identical across the two runs,
and the files here come from the second. `openapi-static.json` comes from the first run; the second run did
not capture that stage.

## Requests

- `GET /api/openapi.json` with `Authorization: Bearer <admin API key>`. The handler ignores the caller.
- `GET /api/v1/platform/apis/parity-sample/openapi.json` and `GET /api/v1/platform/apis/parity-sample/types.ts`,
  both as the admin. `types.ts` is served as `text/plain; charset=utf-8`.
- MCP over HTTP: `POST /mcp` with `Authorization: Bearer <API key>`, `Content-Type: application/json` and
  `Accept: application/json, text/event-stream`, and no session header. v0.2.5 runs stateless JSON mode, so each
  answer is one JSON-RPC message with `Content-Type: application/json`. The first request is
  `{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "parity", "version": "1"}}}`.
  The second is `{"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}}`. The answer has no
  `nextCursor`, so all tools come in one page.
- MCP over stdio: `omzero mcp` with `OMZ_PROFILE` set to the admin profile, which `setup pair` and `setup admin`
  wrote (URL, pinned fingerprint and API key). It reads the same `initialize`, then
  `{"jsonrpc": "2.0", "method": "notifications/initialized"}`, then the same `tools/list`, one per line.
- The member's tool list came from the same HTTP requests made with the member's API key.

## Format

- JSON files are parsed and written again with keys sorted by code point, a 2-space indent, non-ASCII
  characters kept as UTF-8 (not `\u` escapes) and a trailing newline (`json.dumps(…, indent=2, sort_keys=True,
  ensure_ascii=False) + "\n"`). Arrays keep the order the server sent, except `tools` in `mcp-tools.json`.
- Compare JSON files as parsed values, not as text. Object key order on the wire carries no meaning. The
  captured documents hold no fractional numbers.
- `config-api-types.ts` is the response body byte for byte, after the version rule. It ends with a newline.
- `config-api-sample.json` is the request body that was sent, with sorted keys. No rule applies to it.

## Value rules

1. **Version.** A JSON string exactly equal to the server's version becomes `<version>`. The version is
   `0.2.5` for the golden files. For the server under test it is the `version` its `/healthz` reports. The rule
   applies to whole string values only, never to substrings, and it matched exactly these places:
   - `info.version` of `openapi.json`, `openapi-static.json` and `openapi-config-api.json`
   - `http.initialize.serverInfo.version` and `stdio.initialize.serverInfo.version` of `mcp-tools.json`

   In `config-api-types.ts` the substring `0.2.5` would become `<version>`, but the file has none.
2. **Nothing else is volatile in these files.** All of them were searched for UUIDs, RFC 3339 timestamps,
   64-hex fingerprints, `address:port` pairs, the listen, internal and bouncer ports, home, temporary and data
   directory paths, and K3s pod and service addresses. None occur. So no other rule is needed or applied. Such
   a value in the TypeScript server's answer is a difference.

## `mcp-tools.json`

```
{
  "http":  {"initialize": <result of initialize>, "tools": [<tool>, …]},
  "stdio": {"initialize": <result of initialize>, "tools": [<tool>, …]},
  "identical": true,
  "http_member_identical": true,
  "served_order": ["whoami", "list_modules", "api_request", …]
}
```

- `initialize` is the JSON-RPC `result`, not the envelope. `protocolVersion` repeats the client's `2025-06-18`.
- `tools` holds each tool as served, with `name`, `description`, `inputSchema` and `annotations`, sorted by
  `name`. `served_order` keeps the order v0.2.5 sends: `whoami`, `list_modules` and `api_request` first, then
  one tool per operation, sorted by `operationId`. An operation id becomes the tool name by turning `.` into
  `_`, and hyphens stay, as in `x_parity-sample_create`.
- `identical` says that the HTTP and stdio answers are equal after the rules, both the `initialize` result and
  the tool list in served order. `omzero mcp` forwards every message to `/mcp`.
- `http_member_identical` says that a member, with no admin role, gets the same `tools/list` over HTTP as the
  admin. The catalog is built from the API description and never from the caller, so no `http_member` copy is
  kept. It would appear only if the lists differed.
- Counts: 458 tools = 3 fixed + 455 operations (`openapi.json` has 324 paths and 455 operations;
  `openapi-static.json` has 319 paths and 446 operations; `openapi-config-api.json` has 4 paths and 7 operations).
