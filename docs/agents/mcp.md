# MCP

The server is a Model Context Protocol server. Agents that speak MCP get one tool per API operation, with the caller's own identity and permissions.

## Two ways to connect

| Transport | Use it when |
|-----------|-------------|
| **Streamable HTTP** at `https://<server>/mcp` with an API key | The server has a domain and a public certificate, and your client speaks HTTP MCP. |
| **stdio** through `omzero mcp` | Any client, and always for a server without a domain: `omzero` pins the self-signed certificate, which MCP clients cannot do. |

Both need an API key. Make one under **Settings → My API keys**, or let `omzero login` make one. A key's scopes limit what its tools may do.

## Connect an agent from the app

**Settings → Connect an agent**, also in the account menu, does it in one click. **Create key and prompt** makes a personal API key named `Coding agent (<date and time>)` with your own roles, and shows a prompt with a **Copy prompt** button. Paste the prompt into the agent: Claude Code, Codex, Cursor or any other that speaks MCP or runs commands. The prompt holds the key, so it is shown only once, like a new key under **Settings → My API keys**, where you revoke it.

The prompt tells the agent:

- the server's URL the app talks to: the page's address in a browser, the profile's server in the desktop app, with the certificate fingerprint when the app pins one;
- for a server with a domain, the HTTP endpoint `https://<server>/mcp` with the key as `Authorization: Bearer`, and the Claude Code and JSON entries below;
- to install `omzero`, run `omzero login <server> --api-key <key> --profile <host>-agent`, and add `omzero mcp` with `OMZ_PROFILE=<host>-agent`. For a server without a domain, this is the only way, because `omzero` pins the self-signed certificate;
- that every module's operations are tools and commands, which act as you with your permissions;
- to keep the key secret, and that you can delete it in **Settings → My API keys**.

From a terminal, `omzero keys create --data '{"name": "Coding agent"}'` makes a key the same way, and `omzero mcp config` prints the client entries for a profile.

## What the tools are

- One tool per operation in `/api/openapi.json`. Its name is the operation id with dots turned into underscores: `people_list`, `connections_proxy`, `docs_page_create`, `x_assets_create`.
- Its description is the operation's summary and description, followed by the method and path.
- Its input schema holds the path and query parameters by name, and the request body under `body`.
- Every tool carries MCP annotations. `GET` operations are read-only. `DELETE` operations are destructive and idempotent. `PUT` operations are idempotent. Other writes leave `destructiveHint` unset, which clients treat as "may be destructive".
- An operation can override its method. `x-omz-read-only: true` in its OpenAPI entry marks a `POST` that only reads, such as a search or a preflight check. `x-omz-destructive: true` marks any operation destructive. In a server module, put the key on the operation in its `openapi.json`: `"post": {"operationId": "inventory.search", "x-omz-read-only": true, …}`.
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

Admins' agents update the server with `server_update_status`, `server_update_check`, `server_update_apply`, `server_update_settings` and `server_update_settings_set`. `server_update_apply` answers at once; follow `run` in `server_update_status` until `run.outcome` is `done`, `rolled_back` or `failed`. The server restarts on the way, so calls fail for a few seconds. See [Updates](../admin/updates.md).

Admins' agents manage the bundled Keycloak, Vaultwarden and Zulip on K3s with these tools. `server_runtime_show` gives health, images and the last rollout, and `server_runtime_logs` the lines of one container. `server_runtime_reconcile` applies the settings and pinned images, and `server_runtime_restart` replaces one service. The [CLI](cli.md#the-bundled-services) lists what each does.

The MCP endpoint runs in stateless mode and answers with JSON. Anonymous requests get `401`. The `mcp` module can be turned off under **Settings → Modules**.

## Tasks

With the Tasks module on, each Tasks operation is a tool: `tasks_projects`, `tasks_project_create`, `tasks_list`, `tasks_create`, `tasks_get`, `tasks_update`, `tasks_comments`, `tasks_comment`, `tasks_activity`, `tasks_mine`, `tasks_search` and the rest of `contract/tasks.md`. A task is named by its id or its ref, such as `OPS-12`, in `task`; a request body goes in `body`:

```json
{"name": "tasks_get", "arguments": {"task": "OPS-12"}}
{"name": "tasks_update", "arguments": {"task": "OPS-12", "body": {"status": "done", "assignee_id": "0193a8c4-…"}}}
{"name": "tasks_update", "arguments": {"task": "OPS-12", "body": {"assignee_ids": ["0193a8c4-…", "0193a8d0-…"]}}}
{"name": "tasks_assignee_add", "arguments": {"task": "OPS-12", "person": "0193a8d9-…"}}
{"name": "tasks_assignee_remove", "arguments": {"task": "OPS-12", "person": "0193a8c4-…"}}
{"name": "tasks_comment", "arguments": {"task": "OPS-12", "body": {"body": "@[Ada Lovelace](person:0193a8c4-…) done"}}}
```

A task can have several assignees. `assignee_ids` lists them in order, and `assignee_id` is the first of them. A write with `assignee_ids` sets the whole list; a write with only `assignee_id` makes that person the only assignee, as before 0.3.0. `tasks_assignee_add` puts one person at the end of the list and `tasks_assignee_remove` takes one off. `tasks_mine` and the `assignee_id` filter of `tasks_list` find a task for anyone on it.

Each call reaches the engine as the caller, so the task's history names the person behind the agent. Mentions in descriptions and comments notify on their own, and so do new assignees. `tasks_admin_status` and `tasks_admin_sync` need `tasks:admin`. [Tasks](../modules/tasks.md) says what the module does.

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

## Sign

Sign's tools are named after its operations: `sign_info`, `sign_documents_create`, `sign_recipients_set`, `sign_fields_set`, `sign_documents_send`, `sign_documents_links`, `sign_documents_get`, `sign_documents_file`, `sign_templates_use`, `sign_public_link_create`, `sign_shares_create` and the rest of `sign.*` in `/api/openapi.json`. Each call reaches the signing engine as the caller, so the audit trail names the person behind the agent. Upload a PDF through `files`, then work on the draft by its `id`:

```json
{"name": "sign_documents_create", "arguments": {"files": [{"field": "file", "filename": "nda.pdf", "content_base64": "JVBERi0x…"}], "title": "Mutual NDA"}}
{"name": "sign_recipients_set", "arguments": {"id": "7", "body": {"recipients": [{"name": "Bob Ray", "email": "bob@example.net", "role": "signer", "order": 1}, {"name": "Cy Lee", "email": "cy@example.net", "role": "approver", "order": 2}]}}}
{"name": "sign_fields_set", "arguments": {"id": "7", "body": {"fields": [{"recipient_email": "bob@example.net", "type": "signature", "page": 1, "x": 10, "y": 80, "width": 30, "height": 6}, {"recipient_email": "bob@example.net", "type": "date", "page": 1, "x": 60, "y": 80, "width": 20, "height": 4}]}}}
{"name": "sign_documents_update", "arguments": {"id": "7", "body": {"signing_order": "sequential"}}}
{"name": "sign_documents_send", "arguments": {"id": "7", "body": {}}}
{"name": "sign_documents_file", "arguments": {"id": "7", "kind": "signed", "encoding": "base64"}}
```

`sign_info` first: it says whether Sign runs, where links open, whether email works and what the caller may do. `sign_documents_send` answers each recipient's `signing_url`; hand those to the person to pass on, since anyone holding one signs as that recipient. Positions are percent of the page from its top-left corner. `sign_not_installed` means an admin has not installed Sign; `sign_not_draft` that the document was sent and must be voided (`sign_documents_void`, which asks first) to change; `sign_invalid` names the wrong field. `sign_documents_file` with `encoding` `base64` answers the PDF as JSON. Admins' agents run Sign with the `sign_admin_*` tools and back it up with `services_backup` (id `sign`). The [CLI](cli.md#sign) has the same calls as commands.

An NDA or MNDA goes out in one call, and admins' agents edit the wording as HTML with fill-in fields (`<span data-field="counterparty_company"></span>`):

```json
{"name": "sign_nda_send", "arguments": {"kind": "mnda", "body": {"counterparty_name": "Jordan Example", "counterparty_email": "jordan@example.com", "counterparty_company": "Example Corp"}}}
{"name": "sign_nda_get", "arguments": {"kind": "nda"}}
{"name": "sign_nda_update", "arguments": {"kind": "nda", "body": {"html": "<h1>NDA</h1><p>Between <span data-field=\"our_company\"></span> and <span data-field=\"counterparty_company\"></span>.</p><div data-signatures=\"\"></div>"}}}
{"name": "sign_nda_preview", "arguments": {"kind": "nda", "encoding": "base64", "body": {"values": {"counterparty_company": "Example Corp"}}}}
```

`sign_nda_list`, `sign_nda_create`, `sign_nda_delete`, `sign_nda_reset` (asks first), `sign_nda_settings_get`, `sign_nda_settings_set` and `sign_nda_sent_get` (the copy kept of a sent NDA) do the rest; see [Sign](../modules/sign.md#nda-and-mnda-in-one-click).

## Drive

Drive's 75 tools are named after its operations. Each call reaches the file engine as the caller, so the engine records the person behind the agent and its sharing rules apply.

| Area | Tools |
|------|-------|
| Drives | `drive_drives_list`, `drive_drives_get`, `drive_drives_create`, `drive_drives_update`, `drive_drives_delete`, `drive_members_list`, `drive_members_add`, `drive_members_update`, `drive_members_remove` |
| Files and folders | `drive_items_list`, `drive_items_get`, `drive_folders_create`, `drive_items_update`, `drive_items_copy`, `drive_items_delete`, `drive_files_upload`, `drive_files_replace`, `drive_files_content`, `drive_files_text`, `drive_files_link`, `drive_files_download`, `drive_previews_get` |
| Uploads | `drive_uploads_create`, `drive_uploads_list`, `drive_uploads_get`, `drive_uploads_put`, `drive_uploads_cancel` |
| Sharing and links | `drive_shared_list`, `drive_shares_list`, `drive_shares_create`, `drive_shares_update`, `drive_shares_delete`, `drive_links_list`, `drive_links_create`, `drive_links_update`, `drive_links_delete`, `drive_public_get`, `drive_public_content`, `drive_public_upload` |
| Trash and versions | `drive_trash_list`, `drive_trash_restore`, `drive_trash_delete`, `drive_trash_empty`, `drive_versions_list`, `drive_versions_restore`, `drive_versions_content` |
| Search, quota, comments | `drive_search`, `drive_quota_get`, `drive_comments_list`, `drive_comments_create`, `drive_comments_update`, `drive_comments_delete` |
| Sync apps | `drive_sync_get`, `drive_app_tokens_list`, `drive_app_tokens_create`, `drive_app_tokens_delete` |
| Hand-overs | `drive_handovers_list`, `drive_handovers_assign`, `drive_handovers_delete` |
| Live updates | `drive_events` |
| Office files in an editor | `drive_live_base`, `drive_live_save` (agents edit with `drive_files_replace`) |
| Admin (`drive:admin`) | `drive_admin_status`, `drive_admin_install`, `drive_admin_enable`, `drive_admin_disable`, `drive_admin_reconfigure`, `drive_admin_remove`, `drive_admin_purge`, `drive_admin_settings_get`, `drive_admin_settings_set`, `drive_admin_quota_get`, `drive_admin_quota_set`, `drive_admin_secret_rotate`, `drive_admin_sync` |

An item is named by its id in `id`, a drive by its id in `drive`, or `personal` for the caller's own drive. Files go in `files`, as for Sign, and the other form fields beside it:

```json
{"name": "drive_folders_create", "arguments": {"body": {"name": "Reports"}}}
{"name": "drive_files_upload", "arguments": {"files": [{"field": "file", "filename": "notes.txt", "content_base64": "dGhlIHF1b2trYSBjZW5zdXMK"}], "parent_id": "<folder id>"}}
{"name": "drive_items_list", "arguments": {"parent_id": "<folder id>"}}
{"name": "drive_files_text", "arguments": {"id": "<item id>"}}
{"name": "drive_shares_create", "arguments": {"id": "<item id>", "body": {"person_id": "0193a8c4-…", "role": "viewer"}}}
{"name": "drive_search", "arguments": {"q": "census"}}
{"name": "drive_trash_empty", "arguments": {"drive": "personal"}}
```

Each MCP call is at most 4 MiB of JSON, and binary answers come back as text. So:

- Up to about 3 MiB, upload with `drive_files_upload`.
- Above that, open an upload session with `drive_uploads_create` (`name`, `size`). Then send 2 MiB chunks in order with `drive_uploads_put` (`upload`, `offset`, and the chunk in `files` with field `chunk`) until the answer has `done: true` and the new `item`. A chunk at the wrong offset answers `drive_upload_offset`; `drive_uploads_get` has the right one.
- Read text files with `drive_files_text` (up to 4 MiB).
- For bytes, `drive_files_link` answers a URL that works for 5 minutes without signing in; fetch it with any HTTP client.

```json
{"name": "drive_uploads_create", "arguments": {"body": {"name": "survey.bin", "size": 3145728}}}
{"name": "drive_uploads_put", "arguments": {"upload": "<upload id>", "offset": "0", "files": [{"field": "chunk", "filename": "chunk", "content_base64": "…"}]}}
{"name": "drive_uploads_put", "arguments": {"upload": "<upload id>", "offset": "2097152", "files": [{"field": "chunk", "filename": "chunk", "content_base64": "…"}]}}
{"name": "drive_files_link", "arguments": {"id": "<item id>"}}
```

`drive_not_installed` means an admin has not installed Drive, and `drive_off` that it is turned off. `drive_denied` means the engine refuses the change for the caller, such as a viewer of a shared folder. `drive_events` is a server-sent event stream for the app. Agents read the state again instead. Deleting a person with `people_delete` takes `receiver` for their files. [Drive](../modules/drive.md) says what the module does, and the [CLI](cli.md#drive) has the same calls as commands.

## Expenses

Expenses' tools are named after its operations: `expenses_list`, `expenses_create`, `expenses_update`, `expenses_receipts_add`, `expenses_receipts_read`, `expenses_import`, `expenses_export`, `expenses_reimburse` and the rest of `expenses.*` in `/api/openapi.json`. Amounts are decimal strings and receipts go up as base64:

```json
{"name": "expenses_create", "arguments": {"body": {"merchant": "Example Cafe", "amount": "18.40", "currency": "USD", "category": "Meals"}}}
{"name": "expenses_receipts_add", "arguments": {"id": "0198f2c4-...", "body": {"name": "receipt.pdf", "data": "JVBERi0x..."}}}
{"name": "expenses_list", "arguments": {"month": "2026-03", "status": "to_reimburse"}}
```

`labels` on each expense say `over_limit` and `needs_receipt`; they never block a save. `reading_off` from `expenses_receipts_read` means no Anthropic key is set, and the fields are typed by hand. Reimbursing and the `expenses_reading_*` and policy tools need `expenses:admin`. The [CLI](cli.md#expenses) has the same calls as commands. See the [Expenses module](../modules/expenses.md).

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

## Inviting people and their emails

`people_create` without a `password` invites the person: its answer's `invite_link.url` is one link, `https://<server>/join/<token>`, that signs them in once and makes them choose a password. `people_invite` makes a new link for someone who has not joined (the old one stops working) and `people_invite_revoke` withdraws it. Hand the link to a person; never open it yourself, which would use it up. `people_invite_open` and `people_invite_accept` are the join page's own calls.

`people_emails`, `people_email_add`, `people_email_remove` and `people_email_primary` list and change a person's emails. Each email signs in; the primary one gets notifications. Any of them names the person in `id`. An email that is already someone's is `409 email_taken`. The rules are in [contract/people.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/people.md).

`people_delete` deletes a person for good, by id or any email: their account, chat and vault accounts, emails, invites and memberships. What they made stays and shows a deleted user. It refuses the caller (`409 self`) and the last active admin (`409 last_admin`), and needs `people:admin`. Clients see it as destructive; confirm with the person first.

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

## Proxmox

With the Proxmox module on, each of its operations is a tool. They read the clusters the server watches and need `proxmox:read`; adding and removing hosts, enroll codes and settings need `proxmox:admin`. Node ids are `<cluster>/<node>` and guest ids `<cluster>/<vmid>`; pass them as they are, the tools encode the slash.

```json
{"name": "proxmox_overview", "arguments": {}}
{"name": "proxmox_alert_list", "arguments": {}}
{"name": "proxmox_node_get", "arguments": {"id": "omzlab/pve-1"}}
{"name": "proxmox_history", "arguments": {"target": "guest:omzlab/101", "timeframe": "day"}}
{"name": "proxmox_task_list", "arguments": {"errors": true, "limit": 10}}
{"name": "proxmox_task_log", "arguments": {"node": "omzlab/pve-2", "upid": "UPID:pve-2:00006681:0001DFE0:6B22D524:vzdump:202:root@pam:"}}
{"name": "proxmox_enroll_code", "arguments": {"address": "10.0.0.5"}}
```

`proxmox_enroll_code` answers the command a person runs as root on a Proxmox node; hand it to them rather than running it. `proxmox_events` is the stream open screens read and does not end, so agents call `proxmox_overview` again instead. `GET` tools and `proxmox_host_test` are read-only, and `proxmox_host_remove` is destructive. [Proxmox](../modules/proxmox.md) says what the module does.

Routes are under `/api/v1/proxmox`.

| Operation | MCP tool | CLI | Route | What it does |
|-----------|----------|-----|-------|--------------|
| `proxmox.overview` | `proxmox_overview` | `omzero proxmox overview` | GET `/overview` | Clusters, nodes, totals over all nodes and the open alerts. |
| `proxmox.events` | `proxmox_events` | `omzero proxmox events` | GET `/events` | Server-sent `snapshot`, `node`, `guest`, `alert` and `alert_cleared` events. |
| `proxmox.node_get` | `proxmox_node_get` | `omzero proxmox node get <id>` | GET `/nodes/{id}` | One node with its guests, storage, disks, ZFS pools and HA state. |
| `proxmox.guest_list` | `proxmox_guest_list` | `omzero proxmox guest list` | GET `/guests` | Virtual machines and containers; filter by `node`, `type`, `status` and `q`. |
| `proxmox.storage_list` | `proxmox_storage_list` | `omzero proxmox storage list` | GET `/storage` | Storage on every node with used and total bytes. |
| `proxmox.history` | `proxmox_history` | `omzero proxmox history` | GET `/history` | History of `node:<id>`, `guest:<id>` or `storage:<id>` over an hour up to a year. |
| `proxmox.task_list` | `proxmox_task_list` | `omzero proxmox task list` | GET `/tasks` | Recent tasks, newest first; `errors` keeps the failed ones. |
| `proxmox.task_log` | `proxmox_task_log` | `omzero proxmox task log <node> <upid>` | GET `/tasks/{node}/{upid}/log` | The output of one task. |
| `proxmox.journal` | `proxmox_journal` | `omzero proxmox journal` | GET `/journal` | A node's systemd journal, or the cluster log without `node`. |
| `proxmox.alert_list` | `proxmox_alert_list` | `omzero proxmox alert list` | GET `/alerts` | Open alerts, critical first. |
| `proxmox.settings_get` | `proxmox_settings_get` | `omzero proxmox settings get` | GET `/settings` | Poll interval, thresholds and whether alerts notify. |
| `proxmox.settings_put` | `proxmox_settings_put` | `omzero proxmox settings put` | PUT `/settings` | Replace the settings. Admins only. |
| `proxmox.host_list` | `proxmox_host_list` | `omzero proxmox host list` | GET `/hosts` | Enrolled clusters and standalone hosts, with their state. |
| `proxmox.host_add` | `proxmox_host_add` | `omzero proxmox host add` | POST `/hosts` | Add a host by URL and API token. Admins only. |
| `proxmox.host_remove` | `proxmox_host_remove` | `omzero proxmox host remove <id>` | DELETE `/hosts/{id}` | Stop watching a cluster and forget its token. Admins only. |
| `proxmox.host_test` | `proxmox_host_test` | `omzero proxmox host test <id>` | POST `/hosts/{id}/test` | Connect with the stored token and pin, and say what was found. |
| `proxmox.enroll_code` | `proxmox_enroll_code` | `omzero proxmox enroll code` | POST `/enroll-codes` | A one-time code and the command that enrolls a node. Admins only. |
| `proxmox.enroll_script` | `proxmox_enroll_script` | `omzero proxmox enroll script` | GET `/enroll.sh` | The script the command runs on the node. |
| `proxmox.enroll` | `proxmox_enroll` | `omzero proxmox enroll` | POST `/enroll` | What the script sends back with its code. |

## Sidebar

The `ui_sidebar_*` tools read and arrange the sidebar ([Sidebar](../modules/sidebar.md), [contract/ui.md](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/ui.md)). A layout is `{"pinned": [ids], "more": [ids]}` of module ids and sidebar group ids (space ids, such as `procure`). A module neither list names goes under More, a group after the pinned pages.

| Tool | Annotations | What it does |
|------|-------------|--------------|
| `ui_sidebar_get` | read-only | The layout that applies to the caller, and its `source`: `personal`, `default` or `built_in`. Turned-off modules are left out. |
| `ui_sidebar_default_get` | read-only | The server default, with `saved` and `updated_at`; unsaved, Tasks, Chat and Docs pinned. |
| `ui_sidebar_default_put` | idempotent | Sets the server default. Admins only. |
| `ui_sidebar_personal_get` | read-only | The caller's own layout; `saved: false` while they follow the default. |
| `ui_sidebar_personal_put` | idempotent | Sets the caller's own layout, which always beats the default. |
| `ui_sidebar_personal_delete` | destructive, idempotent | Drops it; the caller follows the default again. |

```json
{"name": "ui_sidebar_get", "arguments": {}}
{"name": "ui_sidebar_personal_put", "arguments": {"body": {"pinned": ["chat", "erp"], "more": ["tasks"]}}}
{"name": "ui_sidebar_default_put", "arguments": {"body": {"pinned": ["tasks", "chat", "docs", "erp"]}}}
```

A personal layout lists the modules the person arranged. Modules it leaves out keep their place from the default, so a module added later lands where the admin put it.

## Worked example: Procurement

The Procurement add-on (module id `procure`) shows how a module's operations become tools. An admin installs it from the catalog with `omzero modules install procure`; `services_catalog` lists what else the server offers. Its 214 operations then join the API description, each as one tool:

| Operation id | Tool | Method and path | Annotations |
|--------------|------|-----------------|-------------|
| `procure.requests.list` | `procure_requests_list` | `GET /api/v1/procure/requests` | read-only |
| `procure.requests.create` | `procure_requests_create` | `POST /api/v1/procure/requests` | none |
| `procure.requests.submit` | `procure_requests_submit` | `POST /api/v1/procure/requests/{id}/submit` | none |
| `procure.requests.approve` | `procure_requests_approve` | `POST /api/v1/procure/requests/{id}/approve` | none |
| `procure.requests.cancel` | `procure_requests_cancel` | `POST /api/v1/procure/requests/{id}/cancel` | destructive (`x-omz-destructive`) |
| `procure.vendors.delete` | `procure_vendors_delete` | `DELETE /api/v1/procure/vendors/{id}` | destructive, idempotent |
| `procure.vendor_sites.delete` | `procure_vendor_sites_delete` | `DELETE /api/v1/procure/vendor-sites/{id}` | destructive, idempotent |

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

## Docs

Docs has 84 operations, and each one is a tool. The tools turn on with the Docs module and act as the caller, so a page the caller cannot open is a `404` for the agent too. Writes made through MCP are marked as agent calls in the audit log.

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
|  | `docs.access_request_withdraw` | `docs_access_request_withdraw` | `omzero docs access request withdraw <id>` | DELETE `/pages/{id}/access-requests` | Withdraw your pending access request on a page. |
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
|  | `docs.revision_unname` | `docs_revision_unname` | `omzero docs revision unname <id> <n>` | DELETE `/pages/{id}/versions/{n}/label` | Take the name off a saved version. |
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
|  | `docs.unfurl_batch` | `docs_unfurl_batch` | `omzero docs unfurl batch` | POST `/unfurl/batch` | Preview many links at once. |
|  | `docs.unfurl_sign` | `docs_unfurl_sign` | `omzero docs unfurl sign` | POST `/unfurl/sign` | Sign image links for the proxy. |
|  | `docs.unfurl_image` | `docs_unfurl_image` | `omzero docs unfurl image` | GET `/unfurl/image` | Load a signed preview image. |
| Events | `docs.events` | `docs_events` | `omzero docs events` | GET `/events` | Stream Docs changes you can see as server-sent events. |
| Admin | `docs.health` | `docs_health` | `omzero docs health` | GET `/admin/health` | Read the Docs health counters (docs admins). |
