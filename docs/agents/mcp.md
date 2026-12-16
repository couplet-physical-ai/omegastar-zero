# MCP

The server is a Model Context Protocol server. Agents that speak MCP get one tool per API operation, with the caller's own identity and permissions.

## Two ways to connect

| Transport | Use it when |
|-----------|-------------|
| **Streamable HTTP** at `https://<server>/mcp` with an API key | The server has a domain and a public certificate, and your client speaks HTTP MCP. |
| **stdio** through `omzero mcp` | Any client, and always for a server without a domain: `omzero` pins the self-signed certificate, which MCP clients cannot do. |

Both need an API key. Make one under **Settings → API keys**, or let `omzero login` make one. A key's scopes limit what its tools may do.

## What the tools are

- One tool per operation in `/api/openapi.json`. Its name is the operation id with dots turned into underscores: `people_list`, `connections_proxy`, `docs_page_create`, `x_assets_create`.
- Its description is the operation's summary and description, followed by the method and path.
- Its input schema holds the path and query parameters by name, and the request body under `body`.
- Every tool carries MCP annotations. `GET` operations are read-only. `DELETE` operations are destructive and idempotent. `PUT` operations are idempotent. Other writes leave `destructiveHint` unset, which clients treat as "may be destructive".
- An operation can override its method. `x-omz-read-only: true` in its OpenAPI entry marks a `POST` that only reads, such as a search or a preflight check. `x-omz-destructive: true` marks any operation destructive. In Rust: `#[utoipa::path(post, …, extensions(("x-omz-read-only" = json!(true))))]`.
- Three fixed tools: `whoami` (your account, roles and permissions), `list_modules`, and `api_request`, which sends any method to any path for anything the other tools do not cover.

The tool list follows the live API description. Turning a module off removes its tools, and creating a config API in the Builder adds its tools the next time the client lists them.

Each call runs in-process through the server's normal routes, with the caller's `Authorization` header, so permissions and the audit log work exactly as they do for the app. A failed call returns a tool error whose text names the error code, the message and the hint.

The MCP endpoint runs in stateless mode and answers with JSON. Anonymous requests get `401`. The `mcp` module can be turned off under **Settings → Modules**.

## Worked example: Procurement

The Procurement add-on (module id `procure`) shows how a module's operations become tools. An admin installs it from the catalog with `omzero modules install procure`; `services_catalog` lists what else the server offers. Its 199 operations then join the API description, each as one tool:

| Operation id | Tool | Method and path | Annotations |
|--------------|------|-----------------|-------------|
| `procure.requests.list` | `procure_requests_list` | `GET /api/v1/procure/requests` | read-only |
| `procure.requests.create` | `procure_requests_create` | `POST /api/v1/procure/requests` | none |
| `procure.requests.submit` | `procure_requests_submit` | `POST /api/v1/procure/requests/{id}/submit` | none |
| `procure.requests.approve` | `procure_requests_approve` | `POST /api/v1/procure/requests/{id}/approve` | none |
| `procure.requests.cancel` | `procure_requests_cancel` | `POST /api/v1/procure/requests/{id}/cancel` | destructive (`x-omz-destructive`) |
| `procure.vendors.delete` | `procure_vendors_delete` | `DELETE /api/v1/procure/vendors/{id}` | destructive, idempotent |

A module marks its own destructive `POST` operations with `x-omz-destructive: true` in the OpenAPI document it serves. The server keeps the mark when it merges the document, so the tool carries the hint. Schemas the module leaves untyped, such as `{}`, reach the tool as "any value".

A request goes from draft to purchase order in four calls. The requester creates and submits it, and an approver approves it:

```json
{"name": "procure_requests_create", "arguments": {"body": {
  "requestType": "purchase", "name": "Servo motors for the gripper rig", "vendorId": "0193…",
  "lines": [{"description": "Servo", "quantity": "6", "unitPrice": {"amount": "14.50", "currency": "USD"}}]}}}
{"name": "procure_requests_submit", "arguments": {"id": "0193…"}}
{"name": "procure_requests_list", "arguments": {"view": "needs_my_approval"}}
{"name": "procure_requests_approve", "arguments": {"id": "0193…", "body": {"comment": "Approved"}}}
```

Each call runs as the key's owner. A person without `procure:approve` gets a tool error `forbidden: requests.approve needs procure:approve`. Once approved, `procure_purchase_orders_list` shows the new order, and the requester and approver both find a notice in `notify_inbox` that links to the request. An operation without a request body, such as `procure_requests_submit`, ignores an empty `body`; a `body` with content is refused with a message that the operation takes none.

## Print a ready configuration

```sh
omzero mcp config
```

It prints snippets for the current profile: a command server that runs `omzero mcp`, an HTTP server entry when the server has a public certificate, and a one-line command for Claude Code. Use `OMZ_PROFILE=<name> omzero mcp config` for another profile.

## Client configuration

The examples below name the server `omegastar-zero` and use a profile called `work`.

=== "Claude Code"

    ```sh
    claude mcp add omegastar-zero --env OMZ_PROFILE=work -- omzero mcp
    ```

    Or over HTTP, for a server with a domain:

    ```sh
    claude mcp add --transport http omegastar-zero https://work.example.com/mcp \
      --header "Authorization: Bearer $OMZ_API_KEY"
    ```

=== "Claude Desktop"

    In `claude_desktop_config.json`:

    ```json
    {
      "mcpServers": {
        "omegastar-zero": {
          "command": "omzero",
          "args": ["mcp"],
          "env": {"OMZ_PROFILE": "work"}
        }
      }
    }
    ```

=== "Cursor"

    In `~/.cursor/mcp.json` or `.cursor/mcp.json` in a project:

    ```json
    {
      "mcpServers": {
        "omegastar-zero": {
          "command": "omzero",
          "args": ["mcp"],
          "env": {"OMZ_PROFILE": "work"}
        }
      }
    }
    ```

    Over HTTP:

    ```json
    {
      "mcpServers": {
        "omegastar-zero": {
          "url": "https://work.example.com/mcp",
          "headers": {"Authorization": "Bearer omz_k_…"}
        }
      }
    }
    ```

=== "VS Code"

    In `.vscode/mcp.json`:

    ```json
    {
      "servers": {
        "omegastar-zero": {
          "type": "stdio",
          "command": "omzero",
          "args": ["mcp"],
          "env": {"OMZ_PROFILE": "work"}
        }
      }
    }
    ```

=== "Codex"

    In `~/.codex/config.toml`:

    ```toml
    [mcp_servers.omegastar-zero]
    command = "omzero"
    args = ["mcp"]
    env = { OMZ_PROFILE = "work" }
    ```

=== "Any HTTP client"

    ```json
    {
      "mcpServers": {
        "omegastar-zero": {
          "type": "http",
          "url": "https://work.example.com/mcp",
          "headers": {"Authorization": "Bearer ${OMZ_API_KEY}"}
        }
      }
    }
    ```

Instead of a profile, the stdio bridge also reads `OMZ_URL`, `OMZ_API_KEY` and `OMZ_FINGERPRINT` from its environment.

## Try it by hand

```sh
curl -s https://work.example.com/mcp \
  -H "Authorization: Bearer $OMZ_API_KEY" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc": "2.0", "id": 1, "method": "tools/list"}'
```

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"whoami","arguments":{}}}' | omzero mcp
```
