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

`mentions_search` finds the people, Docs pages and tasks an agent can mention, as the caller may see them. It takes `q` for the words, `kinds` (`person`, `doc`, `task`) to choose, and `limit` and `cursor` to page. It is read-only. Each result has `markup`, the `@[Name](person:<id>)` text to put in a page, a comment or any other text, which the app shows as a link. `mentions_notify` then tells the people a text mentions, as the caller, with a link back to where the text is:

```json
{"name": "mentions_search", "arguments": {"q": "ada", "kinds": "person", "limit": 5}}
{"name": "mentions_notify", "arguments": {"body": {"text": "@[Ada Lovelace](person:0193a8c4-…) please review", "url": "/docs/pages/0193b0c4-…", "title": "Q1 plan"}}}
```

Docs pages and comments notify the people they mention on their own, so `mentions_notify` is for text kept elsewhere. The markup and the rules are in [contract/mentions.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/mentions.md).

The tool list follows the live API description. Turning a module off removes its tools, and creating a config API in the Builder adds its tools the next time the client lists them.

Each call runs in-process through the server's normal routes, with the caller's `Authorization` header, so permissions and the audit log work exactly as they do for the app. A failed call returns a tool error whose text names the error code, the message and the hint.

Admins' agents manage the bundled Keycloak, Vaultwarden and Zulip with the same tools on podman and on K3s. `server_runtime_show` gives health, images and the last rollout, and `server_runtime_logs` the lines of one container. `server_runtime_reconcile` applies the settings and pinned images, and `server_runtime_restart` replaces one service. The [CLI](cli.md#the-bundled-services) lists what each does.

The MCP endpoint runs in stateless mode and answers with JSON. Anonymous requests get `401`. The `mcp` module can be turned off under **Settings → Modules**.

## Tasks

With the Tasks module on, each Tasks operation is a tool: `tasks_projects`, `tasks_project_create`, `tasks_list`, `tasks_create`, `tasks_get`, `tasks_update`, `tasks_comments`, `tasks_comment`, `tasks_activity`, `tasks_mine`, `tasks_search` and the rest of `contract/tasks.md`. A task is named by its id or its ref, such as `OPS-12`, in `task`; a request body goes in `body`:

```json
{"name": "tasks_get", "arguments": {"task": "OPS-12"}}
{"name": "tasks_update", "arguments": {"task": "OPS-12", "body": {"status": "done", "assignee_id": "0193a8c4-…"}}}
{"name": "tasks_comment", "arguments": {"task": "OPS-12", "body": {"body": "@[Ada Lovelace](person:0193a8c4-…) done"}}}
```

Each call reaches the engine as the caller, so the task's history names the person behind the agent. Mentions in descriptions and comments notify on their own. `tasks_admin_status` and `tasks_admin_sync` need `tasks:admin`. [Tasks](../modules/tasks.md) says what the module does.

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
| `server_certificate_rotate_pinned` | destructive | Replaces the pinned self-signed certificate; the answer's `fingerprint` is the new pin. |
| `server_google_set` | idempotent | Turns Google sign-in on with `{client_id, client_secret}`. |
| `server_google_remove` | destructive, idempotent | Turns it off. |
| `server_hostnames_list` | read-only | Services with a host of their own. |
| `server_hostnames_set` | idempotent | Gives `{service}` a host: `{prefix, upstream, port?}`. |
| `server_hostnames_remove` | destructive, idempotent | Takes it away. |

`meetings` defaults to `true`: setting a domain also turns on [Meetings](../modules/meet.md), and removing it turns them off.

A domain change follows the same steps as a person would take: check, read the advice, set, then poll `server_domain_show` until `status` is `active` and `apply.status` is `done`.

```json
{"name": "server_domain_check", "arguments": {"body": {"domain": "work.example.com"}}}
{"name": "server_domain_set", "arguments": {"body": {"domain": "work.example.com"}}}
{"name": "server_domain_show", "arguments": {}}
{"name": "server_hostnames_set", "arguments": {"service": "erp", "body": {"prefix": "erp", "upstream": "10.0.0.5:8080"}}}
```

While the check fails, `server_domain_set` answers `409 domain_not_ready` with the advice. `skip_checks: true` sets it anyway.

## Passwords, passkeys and recovery

Agents manage sign-in methods with these tools. Only creating a passkey and signing in with one need a browser: `me_passkey_register` and `auth_handoff_create` answer a link for the person to open.

| Tool | Hint | What it does |
|------|------|--------------|
| `me_security` | read-only | Your password, passkeys, linked accounts, and whether this server offers passkeys. |
| `me_passkeys_list` | read-only | Your passkeys, paged with `limit` and `cursor`. |
| `me_passkey_rename` | | Renames a passkey: `{"id": "…", "body": {"label": "Work laptop"}}`. |
| `me_passkey_delete` | destructive | Deletes a passkey; `last_credential` when it is the last way in. |
| `me_passkey_register` | | A link that adds a passkey in the browser. |
| `me_password_set` | destructive | Changes your password, with `current`. |
| `me_password_remove` | destructive | Passkeys only from now on; needs a passkey. |
| `access_user_security` | read-only | How someone signs in. Needs `access:read`. |
| `access_user_password_reset` | destructive | A temporary password for someone locked out, shown once. Needs `access:admin`. |
| `access_user_passkeys_clear` | destructive | Removes someone's passkeys, as after a lost device. Needs `access:admin`. |

An API key cannot give a passkey-only account its first password (`session_required`), so a leaked key cannot add a way in. Clients that honour the hints ask before the destructive calls.

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"me_passkeys_list","arguments":{"limit":10}}}' | omzero mcp
echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"access_user_password_reset","arguments":{"id":"0193…","body":{"temporary":true}}}}' | omzero mcp
```

The second answers `{"password": "…", "temporary": true}`. The person signs in with that password and chooses a new one.

## Meetings

The `meet_*` tools make video call rooms on the server's Jitsi Meet and hand out links into them ([Meetings](../modules/meet.md)):

| Tool | Annotations | What it does |
|------|-------------|--------------|
| `meet_rooms_list` | read-only | Rooms with their link, `status` (`live`, `scheduled`, `open`, `ended`) and `participants`; filter with `status`. |
| `meet_rooms_create` | | Makes a room from `{title, slug?, starts_at?, ends_at?, guests_allowed?, chat_channel?, chat_topic?}`. |
| `meet_rooms_get` | read-only | One room by id. |
| `meet_rooms_update` | | Changes `title`, `starts_at`, `ends_at` or `guests_allowed`. Whoever made the room, or an admin. |
| `meet_rooms_delete` | destructive, idempotent | Deletes a room; its link stops working. |
| `meet_join` | | A link into the call for the caller, good for one hour, by room id or room name. |
| `meet_invite` | | Notifies `{people, emails}` who have an account; returns `link` and `share_with`, the addresses to send it to yourself. |
| `meet_status` | read-only | On or off, health, calls now, and `advice` about UDP port 10000 and TURN. |
| `meet_enable` | | Turns meetings on, optionally with `{turn, advertise_ips}`. Admins only. |
| `meet_disable` | destructive | Turns meetings off. Admins only. |

The link `meet_join` returns carries a token that names the caller, so the call shows who joined. Open it in the caller's own browser and keep it out of shared text. Send people the room's `link` instead, or call `meet_invite`.

```json
{"name": "meet_rooms_create", "arguments": {"body": {"title": "Incident review", "chat_channel": "ops", "chat_topic": "incidents"}}}
{"name": "meet_join", "arguments": {"id": "incident-review-3f9a1c"}}
```

Without a domain, `meet_join` answers `409 no_domain` with the hint to set one up.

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
