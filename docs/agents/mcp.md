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
- Tools for `GET` operations are marked read-only.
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

The MCP endpoint runs in stateless mode and answers with JSON. Anonymous requests get `401`. The `mcp` module can be turned off under **Settings → Modules**.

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

## Docs

Docs has 80 operations, and each one is a tool. The tools turn on with the Docs module and act as the caller, so a page the caller cannot open is a `404` for the agent too. Writes made through MCP are marked as agent calls in the audit log.

### Editing by block id

`docs_page_get` with `format: "markdown"` puts a `<!-- b:ID -->` marker before every top-level block and answers `content_rev`. `docs_page_ops` edits by those ids. Each op names a `block_id`: `insert_after`, `insert_before`, `replace` (with `markdown` or ProseMirror `blocks`), `replace_text` (`find` and `replace` inside one block), `set_attrs` and `delete`; `append` adds blocks at the end. A batch applies all or none. Ops on blocks nobody else is editing never conflict.

### `base_rev`

Send the `content_rev` you read. `docs_page_content_put` replaces the whole page and requires it, or `overwrite: true` for a deliberate blind replace. When the page has moved on, both tools answer `409 docs_stale_rev`: read the page again and retry. A `202` with `stored: false` means the write was applied but not stored yet. Do not send it again.

### Personal space

The first `docs_me_get` makes a `~name` space that only its owner sees. Every space and page tool works on it.

### Access

Grants name a principal and a level: `view`, `comment`, `edit` or `admin`. Principals are `everyone`, `person:<uuid>`, `department:<uuid>`, `team:<uuid>`, `group:<uuid>` and `role:<name>`, and `docs_principals_list` finds them. `docs_space_access_update` and `docs_page_access_update` replace the whole list. Send the `etag` from the matching `_get` as `if_match`.

### Copy

`docs_page_copy` refuses with `409 docs_copy_widens` when the copy would let more people read a page than before. `dry_run: true` reports `widens` without writing, and `widen: true` copies anyway.

### Mentions

Write `@[Name](person:<uuid>)` in page content or a comment body. The people mentioned are notified once, and not again when the page is saved later.

### Pages of results

Lists and searches take `limit` and `cursor` and answer `items` and `next_cursor`. A `null` cursor is the last page.

Tree reads (`docs_page_list`, `docs_page_descendants`) answer the whole visible tree up to the limits in `docs_me_get`.

### Hints

Hints follow the method. `GET` tools are read-only, `DELETE` tools are destructive and `PUT` tools are idempotent. These `POST` and `PUT` tools are marked destructive because they overwrite or delete: `docs_page_content_put`, `docs_page_ops`, `docs_revision_restore`, `docs_page_access_update`, `docs_space_access_update`, `docs_page_labels_set`, `docs_space_delete` and `docs_trash_purge`.

### Routes without tools

Live editing (`GET /api/v1/docs/pages/{id}/live`, a WebSocket) and `GET /api/v1/docs/quick`, an alias of `docs_quick_find`, have no tools. The Docs inbox is the server's notification inbox (`notify_inbox`). Each tool's description holds the same rules in more detail, with its error codes.

### A worked sequence

A worked sequence, as a person's API key:

```json
{"name": "docs_me_get", "arguments": {}}
{"name": "docs_space_create", "arguments": {"body": {"key": "ENG", "name": "Engineering"}}}
{"name": "docs_page_create", "arguments": {"body": {"space_key": "~ana", "title": "Notes", "format": "markdown", "content": "# Hi\n\n@[Bo Li](person:0193…)"}}}
{"name": "docs_page_get", "arguments": {"id": "0194…", "format": "markdown"}}
{"name": "docs_page_ops", "arguments": {"id": "0194…", "body": {"base_rev": 3, "ops": [{"op": "replace", "block_id": "b7Kq", "markdown": "Updated"}]}}}
{"name": "docs_page_move", "arguments": {"id": "0194…", "body": {"space_key": "ENG", "parent_id": null}}}
{"name": "docs_comment_create", "arguments": {"id": "0194…", "body": {"body": "Can you check this, @[Bo Li](person:0193…)?"}}}
{"name": "docs_space_access_update", "arguments": {"key": "ENG", "body": {"if_match": "…", "grants": [{"principal": "everyone", "level": "view"}, {"principal": "team:0192…", "level": "edit"}, {"principal": "person:0193…", "level": "admin"}]}}}
{"name": "docs_search", "arguments": {"q": "release checklist", "limit": 20}}
```

Routes are under `/api/v1/docs`. The CLI column is the same operation as a command; see [CLI](cli.md#docs).

| Area | Operation | MCP tool | CLI | Route | What it does |
|------|-----------|----------|-----|-------|--------------|
| Me | `docs.me_get` | `docs_me_get` | `omzero docs me get` | GET `/me` | Who you are to Docs, your personal space and the server's limits. |
| Spaces | `docs.spaces_list` | `docs_spaces_list` | `omzero docs spaces list` | GET `/spaces` | List the spaces you can see. |
|  | `docs.space_create` | `docs_space_create` | `omzero docs space create` | POST `/spaces` | Create a team space. |
|  | `docs.space_get` | `docs_space_get` | `omzero docs space get <key>` | GET `/spaces/{key}` | Get one space with its home page. |
|  | `docs.space_update` | `docs_space_update` | `omzero docs space update <key>` | PATCH `/spaces/{key}` | Change a space's name, description, icon, home page or archive state. |
|  | `docs.space_delete` | `docs_space_delete` | `omzero docs space delete <key>` | DELETE `/spaces/{key}` | Delete a space (server admins can restore it). |
|  | `docs.space_restore` | `docs_space_restore` | `omzero docs space restore <key>` | POST `/spaces/{key}/restore` | Restore a deleted space (server admins). |
|  | `docs.page_list` | `docs_page_list` | `omzero docs page list <key>` | GET `/spaces/{key}/tree` | The page tree of a space. |
| Stars and recent | `docs.space_star` | `docs_space_star` | `omzero docs space star <key>` | PUT `/spaces/{key}/star` | Star a space. |
|  | `docs.space_unstar` | `docs_space_unstar` | `omzero docs space unstar <key>` | DELETE `/spaces/{key}/star` | Unstar a space. |
|  | `docs.favorite_add` | `docs_favorite_add` | `omzero docs favorite add <id>` | PUT `/pages/{id}/star` | Star a page. |
|  | `docs.favorite_remove` | `docs_favorite_remove` | `omzero docs favorite remove <id>` | DELETE `/pages/{id}/star` | Unstar a page. |
|  | `docs.favorites_list` | `docs_favorites_list` | `omzero docs favorites list` | GET `/starred` | List your starred pages and spaces. |
|  | `docs.recent_list` | `docs_recent_list` | `omzero docs recent list` | GET `/recent` | List the pages you visited or edited lately. |
| Pages: read | `docs.page_get` | `docs_page_get` | `omzero docs page get <id>` | GET `/pages/{id}` | Get a page with its content as JSON, Markdown, HTML or text. |
|  | `docs.page_children` | `docs_page_children` | `omzero docs page children <id>` | GET `/pages/{id}/children` | List a page's children in sibling order. |
|  | `docs.page_descendants` | `docs_page_descendants` | `omzero docs page descendants <id>` | GET `/pages/{id}/descendants` | The visible page tree below a page. |
|  | `docs.page_ancestors` | `docs_page_ancestors` | `omzero docs page ancestors <id>` | GET `/pages/{id}/ancestors` | List a page's ancestors, root first. |
|  | `docs.page_backlinks` | `docs_page_backlinks` | `omzero docs page backlinks <id>` | GET `/pages/{id}/backlinks` | List the pages you can view that link to or include a page. |
|  | `docs.page_export` | `docs_page_export` | `omzero docs page export <id>` | GET `/pages/{id}/export` | Export a page, or its subtree as a zip. |
|  | `docs.page_state` | `docs_page_state` | `omzero docs page state <id>` | GET `/pages/{id}/state` | Read what a Yjs client lacks of a page's live document. |
| Pages: write | `docs.page_create` | `docs_page_create` | `omzero docs page create` | POST `/pages` | Create a page from Markdown, HTML, JSON or a template. |
|  | `docs.page_update` | `docs_page_update` | `omzero docs page update <id>` | PATCH `/pages/{id}` | Change a page's title, icon, width, status, verification or owner. |
|  | `docs.page_content_put` | `docs_page_content_put` | `omzero docs page content put <id>` | PUT `/pages/{id}/content` | Replace a page's whole content (JSON, Markdown or HTML). |
|  | `docs.page_ops` | `docs_page_ops` | `omzero docs page ops <id>` | POST `/pages/{id}/ops` | Edit a page block by block (insert, replace, delete, move). |
| Pages: move and trash | `docs.page_move` | `docs_page_move` | `omzero docs page move <id>` | POST `/pages/{id}/move` | Move or reorder a page with its subtree. |
|  | `docs.page_copy` | `docs_page_copy` | `omzero docs page copy <id>` | POST `/pages/{id}/copy` | Copy a page, optionally with its subtree. |
|  | `docs.page_trash` | `docs_page_trash` | `omzero docs page trash <id>` | DELETE `/pages/{id}` | Move a page and its subtree to the trash. |
|  | `docs.trash_restore` | `docs_trash_restore` | `omzero docs trash restore <id>` | POST `/pages/{id}/restore` | Restore a trashed page with the pages trashed with it. |
|  | `docs.trash_purge` | `docs_trash_purge` | `omzero docs trash purge <id>` | DELETE `/pages/{id}/forever` | Delete a trashed page and its subtree forever. |
|  | `docs.trash_list` | `docs_trash_list` | `omzero docs trash list` | GET `/trash` | List a space's trash. |
| Sharing | `docs.space_access_get` | `docs_space_access_get` | `omzero docs space access get <key>` | GET `/spaces/{key}/access` | Read who can open a space. |
|  | `docs.space_access_update` | `docs_space_access_update` | `omzero docs space access update <key>` | PUT `/spaces/{key}/access` | Replace who can open a space. |
|  | `docs.page_access_get` | `docs_page_access_get` | `omzero docs page access get <id>` | GET `/pages/{id}/access` | Read who can open a page. |
|  | `docs.page_access_update` | `docs_page_access_update` | `omzero docs page access update <id>` | PUT `/pages/{id}/access` | Restrict a page or make it inherit again. |
|  | `docs.principals_list` | `docs_principals_list` | `omzero docs principals list` | GET `/principals` | List the principals a grant can name. |
|  | `docs.access_request_create` | `docs_access_request_create` | `omzero docs access request create <id>` | POST `/pages/{id}/access-requests` | Ask for access to a page. |
|  | `docs.access_requests_list` | `docs_access_requests_list` | `omzero docs access requests list` | GET `/access-requests` | List access requests you can decide. |
|  | `docs.access_request_grant` | `docs_access_request_grant` | `omzero docs access request grant <id>` | POST `/access-requests/{id}/grant` | Grant an access request. |
|  | `docs.access_request_deny` | `docs_access_request_deny` | `omzero docs access request deny <id>` | POST `/access-requests/{id}/deny` | Deny an access request. |
| Comments | `docs.comments_list` | `docs_comments_list` | `omzero docs comments list <id>` | GET `/pages/{id}/comments` | List a page's comment threads with their replies. |
|  | `docs.comment_create` | `docs_comment_create` | `omzero docs comment create <id>` | POST `/pages/{id}/comments` | Comment on a page, start an inline thread or reply. |
|  | `docs.comment_update` | `docs_comment_update` | `omzero docs comment update <id>` | PATCH `/comments/{id}` | Edit your own comment. |
|  | `docs.comment_delete` | `docs_comment_delete` | `omzero docs comment delete <id>` | DELETE `/comments/{id}` | Delete a comment, keeping its replies threaded. |
|  | `docs.comment_resolve` | `docs_comment_resolve` | `omzero docs comment resolve <id>` | POST `/comments/{id}/resolve` | Resolve a comment thread. |
|  | `docs.comment_reopen` | `docs_comment_reopen` | `omzero docs comment reopen <id>` | POST `/comments/{id}/reopen` | Reopen a resolved comment thread. |
|  | `docs.reaction_add` | `docs_reaction_add` | `omzero docs reaction add` | PUT `/reactions` | React to a page or comment with an emoji. |
|  | `docs.reaction_remove` | `docs_reaction_remove` | `omzero docs reaction remove` | DELETE `/reactions` | Take back your emoji reaction. |
| Versions | `docs.revisions_list` | `docs_revisions_list` | `omzero docs revisions list <id>` | GET `/pages/{id}/versions` | List a page's saved versions, newest first. |
|  | `docs.revision_create` | `docs_revision_create` | `omzero docs revision create <id>` | POST `/pages/{id}/versions` | Save the page's current content as a named version. |
|  | `docs.revision_get` | `docs_revision_get` | `omzero docs revision get <id> <n>` | GET `/pages/{id}/versions/{n}` | Read one saved version of a page as JSON, Markdown, HTML or text. |
|  | `docs.revision_diff` | `docs_revision_diff` | `omzero docs revision diff <id> <n>` | GET `/pages/{id}/versions/{n}/diff` | Compare a saved version with another version or the current page. |
|  | `docs.revision_restore` | `docs_revision_restore` | `omzero docs revision restore <id> <n>` | POST `/pages/{id}/versions/{n}/restore` | Restore a saved version's content onto the page. |
| Search | `docs.search` | `docs_search` | `omzero docs search` | GET `/search` | Search the pages you can view by words, with typo matching on titles. |
|  | `docs.quick_find` | `docs_quick_find` | `omzero docs quick find` | GET `/search/quick` | Find pages you can view by part of their title. |
|  | `docs.resolve` | `docs_resolve` | `omzero docs resolve` | GET `/resolve` | Find the page a link points to. |
| Labels | `docs.labels_list` | `docs_labels_list` | `omzero docs labels list` | GET `/labels` | List labels on pages you can view, with how many such pages carry each. |
|  | `docs.label_pages` | `docs_label_pages` | `omzero docs label pages <name>` | GET `/labels/{name}/pages` | List the pages you can view that carry a label, newest first. |
|  | `docs.page_labels_add` | `docs_page_labels_add` | `omzero docs page labels add <id>` | POST `/pages/{id}/labels` | Add one label to a page. |
|  | `docs.page_labels_set` | `docs_page_labels_set` | `omzero docs page labels set <id>` | PUT `/pages/{id}/labels` | Replace a page's labels. |
|  | `docs.page_label_remove` | `docs_page_label_remove` | `omzero docs page label remove <id> <name>` | DELETE `/pages/{id}/labels/{name}` | Remove one label from a page. |
| Watch | `docs.page_watch` | `docs_page_watch` | `omzero docs page watch <id>` | PUT `/pages/{id}/watch` | Watch a page. |
|  | `docs.page_unwatch` | `docs_page_unwatch` | `omzero docs page unwatch <id>` | DELETE `/pages/{id}/watch` | Stop watching a page. |
|  | `docs.space_watch` | `docs_space_watch` | `omzero docs space watch <key>` | PUT `/spaces/{key}/watch` | Watch a space. |
|  | `docs.space_unwatch` | `docs_space_unwatch` | `omzero docs space unwatch <key>` | DELETE `/spaces/{key}/watch` | Stop watching a space. |
| Files | `docs.attachments_list` | `docs_attachments_list` | `omzero docs attachments list <id>` | GET `/pages/{id}/attachments` | List a page's attachments, newest first. |
|  | `docs.attachment_upload` | `docs_attachment_upload` | `omzero docs attachment upload <id>` | POST `/pages/{id}/attachments` | Upload a file to a page (up to 64 MiB). |
|  | `docs.attachment_get` | `docs_attachment_get` | `omzero docs attachment get <id>` | GET `/attachments/{id}/content` | Download an attachment's bytes. |
|  | `docs.attachment_delete` | `docs_attachment_delete` | `omzero docs attachment delete <id>` | DELETE `/attachments/{id}` | Delete an attachment from its page. |
|  | `docs.file_get` | `docs_file_get` | `omzero docs file get <id> <blob_id>` | GET `/pages/{id}/files/{blob_id}` | Download a file attached to a page by its file id. |
| Templates | `docs.templates_list` | `docs_templates_list` | `omzero docs templates list` | GET `/templates` | List templates. |
|  | `docs.template_create` | `docs_template_create` | `omzero docs template create` | POST `/templates` | Create a template from JSON, Markdown or a page. |
|  | `docs.template_get` | `docs_template_get` | `omzero docs template get <id>` | GET `/templates/{id}` | Get a template with its content. |
|  | `docs.template_update` | `docs_template_update` | `omzero docs template update <id>` | PATCH `/templates/{id}` | Change a template. |
|  | `docs.template_delete` | `docs_template_delete` | `omzero docs template delete <id>` | DELETE `/templates/{id}` | Delete a template. |
|  | `docs.template_use` | `docs_template_use` | `omzero docs template use <id>` | POST `/templates/{id}/use` | Make a page from a template. |
| Links | `docs.unfurl` | `docs_unfurl` | `omzero docs unfurl` | GET `/unfurl` | Preview a link as a card. |
| Events | `docs.events` | `docs_events` | `omzero docs events` | GET `/events` | Stream Docs changes you can see as server-sent events. |
| Admin | `docs.health` | `docs_health` | `omzero docs health` | GET `/admin/health` | Read the Docs health counters (docs admins). |
|  | `docs.import_map` | `docs_import_map` | `omzero docs import map` | GET `/import/map` | Where an imported source record landed. |
