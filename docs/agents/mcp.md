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
- An operation can override its method: `x-omz-read-only: true` in its OpenAPI entry marks a `POST` that only reads, such as a search or a preflight check, and `x-omz-destructive: true` marks any operation destructive. In Rust: `#[utoipa::path(post, …, extensions(("x-omz-read-only" = json!(true))))]`.
- Three fixed tools: `whoami` (your account, roles and permissions), `list_modules`, and `api_request`, which sends any method to any path for anything the other tools do not cover.

The tool list follows the live API description. Turning a module off removes its tools, and creating a config API in the Builder adds its tools the next time the client lists them.

Each call runs in-process through the server's normal routes, with the caller's `Authorization` header, so permissions and the audit log work exactly as they do for the app. A failed call returns a tool error whose text names the error code, the message and the hint.

The MCP endpoint runs in stateless mode and answers with JSON. Anonymous requests get `401`. The `mcp` module can be turned off under **Settings → Modules**.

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
