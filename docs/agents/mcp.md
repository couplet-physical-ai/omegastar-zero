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

## Mentioning people and pages

`mentions_search` finds the people and Docs pages an agent can mention, as the caller may see them. It takes `q` for the words, `kinds` (`person`, `doc`) to choose, and `limit` and `cursor` to page. It is read-only. Each result has `markup`, the `@[Name](person:<id>)` text to put in a page, a comment or any other text, which the app shows as a link. `mentions_notify` then tells the people a text mentions, as the caller, with a link back to where the text is:

```json
{"name": "mentions_search", "arguments": {"q": "ada", "kinds": "person", "limit": 5}}
{"name": "mentions_notify", "arguments": {"body": {"text": "@[Ada Lovelace](person:0193a8c4-…) please review", "url": "/docs/pages/0193b0c4-…", "title": "Q1 plan"}}}
```

Docs pages and comments notify the people they mention on their own, so `mentions_notify` is for text kept elsewhere. The markup and the rules are in [contract/mentions.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/mentions.md).

The tool list follows the live API description. Turning a module off removes its tools, and creating a config API in the Builder adds its tools the next time the client lists them.

Each call runs in-process through the server's normal routes, with the caller's `Authorization` header, so permissions and the audit log work exactly as they do for the app. A failed call returns a tool error whose text names the error code, the message and the hint.

Admins' agents manage the bundled Keycloak, Vaultwarden and Zulip with the same tools on podman and on K3s. `server_runtime_show` gives health, images and the last rollout, and `server_runtime_logs` the lines of one container. `server_runtime_reconcile` applies the settings and pinned images, and `server_runtime_restart` replaces one service. The [CLI](cli.md#the-bundled-services) lists what each does.

The MCP endpoint runs in stateless mode and answers with JSON. Anonymous requests get `401`. The `mcp` module can be turned off under **Settings → Modules**.

## ERP

The ERP's tools are named after its operations: `erp_info`, `erp_suppliers_create`, `erp_pos_create`, `erp_pos_submit`, `erp_bills_create`, `erp_bills_pay`, `erp_approvals_list`, `erp_approvals_act`, `erp_reports_run` and the rest of `erp.*` in `/api/openapi.json`. Each call runs in the books as the caller's own ERP user, so the books record the person behind the agent, and their ERPNext roles apply.

```json
{"name": "erp_info", "arguments": {}}
{"name": "erp_suppliers_create", "arguments": {"body": {"name": "Mesa Thermal", "email": "ap@mesa.example"}}}
{"name": "erp_pos_create", "arguments": {"body": {"supplier": "Mesa Thermal", "required_by": "2027-01-05", "lines": [{"item": "MEDIA-1", "qty": 12}]}}}
{"name": "erp_pos_submit", "arguments": {"id": "PUR-ORD-2026-00001"}}
{"name": "erp_bills_create", "arguments": {"body": {"from_po": "PUR-ORD-2026-00001", "bill_no": "MESA-1001", "due_date": "2027-01-15"}}}
{"name": "erp_approvals_act", "arguments": {"doctype": "purchase_order", "id": "PUR-ORD-2026-00002", "body": {"action": "Approve"}}}
{"name": "erp_reports_run", "arguments": {"name": "Accounts Payable", "body": {"filters": {"supplier": "Mesa Thermal"}}}}
```

`erp_info` first: it says whether the ERP is installed, the company and currency, and what the caller may do (`can.purchase`, `can.accounts`, `can.approve`, `can.admin`). A tool error naming `erp_not_installed` means there are no books yet. `forbidden` means the caller lacks the permission or the ERPNext role. `erp_invalid` lists the wrong fields. Submitting, cancelling and paying change the books, so confirm them with the person first. Admins' agents install and run the ERP with the `erp_admin_*` tools, and back it up with `services_backup` and `services_restore` (id `erp`). The [CLI](cli.md#erp) has the same calls as commands.

## Server administration tools

An admin's agent can move a server to a domain, upload a certificate and turn on Google sign-in with these tools (`contract/server-api.md`):

| Tool | Annotations | What it does |
|------|-------------|--------------|
| `server_domain_show` | read-only | Domain, certificate status, issuer and expiry, `google.redirect_uri`, the `apply` job, service hosts. |
| `server_domain_check` | read-only | Preflight of `{domain}`: DNS records against the server's addresses, port 443, `ready` and `advice`. |
| `server_domain_set` | idempotent | Sets `{domain, skip_checks?, meetings?}`; answers `202` and moves the services in the background. |
| `server_domain_remove` | destructive, idempotent | Removes the domain. |
| `server_certificate_set` | idempotent | Serves `{cert_pem, key_pem}` for the DNS names it covers. |
| `server_certificate_remove` | destructive, idempotent | Stops using the uploaded certificate. |
| `server_google_set` | idempotent | Turns Google sign-in on with `{client_id, client_secret}`. |
| `server_google_remove` | destructive, idempotent | Turns it off. |
| `server_hostnames_list` | read-only | Services with a host of their own. |
| `server_hostnames_set` | idempotent | Gives `{service}` a host: `{prefix, upstream, port?}`. |
| `server_hostnames_remove` | destructive, idempotent | Takes it away. |

A domain change follows the same steps as a person would take: check, read the advice, set, then poll `server_domain_show` until `status` is `active` and `apply.status` is `done`.

```json
{"name": "server_domain_check", "arguments": {"body": {"domain": "work.example.com"}}}
{"name": "server_domain_set", "arguments": {"body": {"domain": "work.example.com"}}}
{"name": "server_domain_show", "arguments": {}}
{"name": "server_hostnames_set", "arguments": {"service": "erp", "body": {"prefix": "erp", "upstream": "10.0.0.5:8080"}}}
```

`server_domain_set` answers `409 domain_not_ready` with the advice as the message while the check fails; `skip_checks: true` overrides it, for a private network with an uploaded certificate.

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
