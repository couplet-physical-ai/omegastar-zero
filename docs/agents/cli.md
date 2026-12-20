# CLI

`omzero` is one binary with three jobs: the server daemon, the installer that runs on the VM, and a client for people, scripts and agents. The client reaches every server operation, because most of its commands are generated from the server's own API description.

## Install

```sh
bun add -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz
# or
npm install -g https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero.tgz
```

The npm package downloads the release binary for your system and runs it. Release binaries exist for Linux (x86_64, aarch64) and macOS (Apple silicon, Intel).

```sh
omzero version
omzero --help
```

## Commands

| Command | Runs on | What it does |
|---------|---------|--------------|
| `omzero login` | Your computer | Signs in with email and password and saves a profile with a new personal API key, or saves a key you made in the app (`--api-key`). |
| `omzero logout [profile]` | Your computer | Deletes the profile's own API key on the server and forgets the profile. |
| `omzero profile list\|use\|show\|remove` | Your computer | Manages saved servers. |
| `omzero account show\|password\|passkeys` | Your computer | Your password and passkeys. See [Passwords and passkeys](#passwords-and-passkeys). |
| `omzero setup pair\|database\|domain\|sso\|admin\|status` | Your computer | Walks a new server through setup. See [Install](../install.md). |
| `omzero api <METHOD> <PATH>` | Your computer | Sends one request to any path. |
| `omzero <tag> <op> …` | Your computer | Any operation of the API, generated from `/api/openapi.json`. |
| `omzero modules list\|get\|install\|update\|enable\|disable\|secret\|remove\|logs` | Your computer | Manages [service modules](../build/service.md): `install` takes a manifest file, a manifest URL, an image or the id of an add-on from `omzero services catalog`. |
| `omzero server domain\|certificate\|google\|hostnames\|runtime …` | Your computer, or the VM as root | Changes the domain, certificates, Google sign-in and service hosts of a set-up server, and runs its bundled services. See [Server administration](#server-administration) and [The bundled services](#the-bundled-services). |
| `omzero server update status\|check\|apply\|settings …` | Your computer, or the VM as root | Updates the server to the latest release and follows it through the restart. See [Server updates](#server-updates). |
| `omzero self-update [--check]` | Your computer | Replaces this `omzero` with the latest release's, checked against the release's `SHA256SUMS`. |
| `omzero ui sidebar get\|default\|personal …` | Your computer | Reads and arranges the sidebar: the server default and your own. See [Sidebar](#sidebar). |
| `omzero mcp` | Your computer | A stdio MCP server forwarded to the server's `/mcp`. See [MCP](mcp.md). |
| `omzero mcp config` | Your computer | Prints MCP client configuration for the current profile. |
| `omzero install` | The VM, as root | Installs or upgrades the server, and K3s when the VM has none; see [K3s](../k3s.md). |
| `omzero pair` | The VM, as root | Prints the pairing code while setup runs. |
| `omzero status` | The VM, as root | Shows the service, version, certificate fingerprint and setup steps. |
| `omzero admin reset-password\|clear-passkeys` | The VM, as root | Gets someone back in: a temporary password, or no more passkeys. |
| `omzero serve` | The VM | Runs the daemon; the systemd unit calls it. |
| `omzero version` | Anywhere | Prints the version. |

`--json` on any command that asks the server prints the server's raw JSON instead of a table. Pass it whenever the output goes to a file or to `jq`; without it the CLI prints the table there too. The local `profile` commands print text either way.

Exit codes are `0` on success, `2` for a usage mistake such as an unknown command or option, and `1` for anything else, including errors from the server. Errors print the server's code, message and hint.

## Sign in and profiles

```sh
OMZ_PASSWORD='…' omzero login https://work.example.com --email ada@example.com
```

A server without a domain has a certificate no trusted authority signed. `login` then prints its SHA-256 fingerprint and asks whether to trust it; compare it with the fingerprint `sudo omzero status` prints on the VM. Without a terminal, pass `--yes` to trust it, or give the fingerprint you already know (plain hex or openssl's colon form) and nothing is asked:

```sh
OMZ_PASSWORD='…' omzero login https://203.0.113.7:7443 --email ada@example.com --profile lab
OMZ_PASSWORD='…' omzero login https://203.0.113.7:7443 --fingerprint 3f9a…e1 --email ada@example.com --profile lab
```

A pairing code (`OMZ1-…`, from `sudo omzero pair` while setup runs) also works in place of the URL: it names the server and pins its certificate. `--url <URL>` is the same as the first argument.

`login` creates a personal API key named after the server and saves it in a profile. The profile is named after the server's host unless you pass `--profile`, and it becomes the current one. `omzero setup admin` does the same for the first admin.

The profile file holds the key and, after a password sign-in, an app session too. `omzero profile show` prints both shortened, so read them there and leave the file alone.

An agent signs in with a key made for it under **Settings → Connect an agent** or **Settings → My API keys** instead:

```sh
omzero login https://work.example.com --api-key omz_k_… --profile work-agent
OMZ_PROFILE=work-agent omzero api GET /api/me
```

`--api-key` checks the key with `GET /api/me`, saves it in the profile and makes no new key. With `--api-key -` the key comes from standard input, as in `omzero login https://work.example.com --api-key - < key.txt`, so it stays out of `ps` and the shell history. The certificate is handled as above, so a server without a domain needs `--fingerprint` or `--yes`. The profile becomes the current one only when no profile is current yet. Otherwise the current one stays, so a key made for an agent does not change which server your own commands and the desktop app use. Pick the agent's profile with `OMZ_PROFILE` or `omzero profile use`.

```sh
omzero profile list          # * marks the current profile
omzero profile use lab
omzero profile show          # secrets shortened
omzero profile remove lab    # forgets the profile; its key stays valid on the server
omzero logout lab            # deletes the profile's own key on the server, then forgets the profile
```

`omzero logout` deletes only the key the profile signs in with, which `GET /api/keys` marks as `current`. Other keys keep working, even ones with the same name. If the server cannot be reached or is older than v0.3.0, the profile is still forgotten. The command then says the key may remain, and you can delete it in Settings → My API keys. A second `omzero login` makes its profile the current one and says so, with the command to switch back.

Profiles live in `~/.config/omegastar-zero/profiles.toml` (or under `$XDG_CONFIG_HOME`), mode 0600, on Linux and macOS alike. The desktop app shares the file.

```toml
current = "lab"

[profiles.lab]
url = "https://203.0.113.7:7443"
fingerprint = "3f9a…e1"
api_key = "omz_k_…"
```

These environment variables take precedence over the file, so scripts and agents can run without one:

| Variable | Meaning |
|----------|---------|
| `OMZ_URL` | Server URL. |
| `OMZ_API_KEY` | API key. |
| `OMZ_FINGERPRINT` | Pinned certificate fingerprint. |
| `OMZ_PROFILE` | Profile to use instead of the current one. |

```sh
OMZ_URL=https://work.example.com OMZ_API_KEY=omz_k_… omzero people list
```

## Passwords and passkeys

On a server with a domain, sign in with a passkey instead of a password. `omzero` opens the system browser, where your device signs in, and waits for the session:

```sh
omzero login https://work.example.com --passkey
```

`--google` signs in with Google in the browser instead. Without a browser on this machine, open the printed link on any device; the CLI waits up to ten minutes. After an admin reset, your password is temporary: `login` asks for a new one, or takes it from `--new-password` or `OMZ_NEW_PASSWORD`.

```sh
OMZ_PASSWORD='temporary one' OMZ_NEW_PASSWORD='my own' omzero login https://work.example.com --email ada@example.com
```

`omzero account` manages your own sign-in methods:

```sh
omzero account show                                  # password, passkeys, linked accounts
omzero account passkeys add                          # opens the browser to create one
omzero account passkeys list
omzero account passkeys rename 5c1f… "Work laptop"
omzero account passkeys delete 5c1f…                 # refused for your last way in
omzero account password                              # change it, or set one on a passkey-only account
omzero account password --remove                     # passkeys only from now on
```

`account password` asks for the current and the new password; scripts pass `--current` and `--new`. It sends the profile's app session, because only a session may set the first password of a passkey-only account; an API key alone gets `session_required`.

Admins reset someone else's access with the generated commands, by person id:

```sh
omzero access user-security 0193…
omzero access user-password-reset 0193… --data '{"temporary": true}'
omzero access user-passkeys-clear 0193…
```

On the server machine, root does the same by email without signing in, through [local root access](https://github.com/couplet-physical-ai/omegastar-zero/blob/main/contract/server-api.md#local-root-access). This is the way back in when no admin can sign in:

```sh
sudo omzero admin reset-password ada@example.com
sudo omzero admin reset-password ada@example.com --password '…' --permanent
sudo omzero admin clear-passkeys ada@example.com
```

The first prints a temporary password once; the person signs in with it and chooses their own.

## Generated commands

Every operation in `/api/openapi.json` is a command. Its words come from the operation id: `people.list` is `omzero people list`, `people.teams_create` is `omzero people teams-create` (or `teams_create`), and the config API operation `x.assets.create` is `omzero x assets create`.

```text
omzero <words of the operation id> [path parameters…] [--<parameter> <value>]… [--data <json>|@<file>]
```

- **Path parameters** follow the words, in the order they appear in the path.
- **Query parameters** are options: `--q ada --limit 5`. Values that are not strings in the schema are parsed as JSON, so `--active false` sends a boolean.
- **The request body** is `--data` with inline JSON, or `--data @file.json` to read a file.
- An operation without a request body ignores `--data '{}'`, and refuses any other `--data` with a message that it takes none.

`--help` after a command explains it from the API description. It shows the summary, the method and path, the description, each path parameter and each option with its type, allowed values and meaning. For a JSON body it lists the top-level fields, marks the required ones and ends with an example `--data` that sends them. A refused command line points at that help.

```text
$ omzero crm deals create --help
Usage: omzero crm deals create [options]

Add a deal
POST /api/v1/crm/deals

Adds a deal. Only name is required: stage defaults to new and currency to USD.
amount is in major units, such as 1200.5; close_date is YYYY-MM-DD. person_id is
the point of contact.

Options:
  --data <json or @file>  Required. The request body as JSON text or @file.

Body fields:
  name        string, required. Required, not blank.
  amount      number. In major units, such as 1200.5.
  …
  stage       string. Defaults to new. One of: new, screening, meeting,
              proposal, customer.

Example:
  omzero crm deals create --data '{"name": "…"}'
```

```sh
omzero people list --q ada --limit 5
omzero people get 0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4
omzero people update 0193a8c4-… --data '{"title": "Staff engineer"}'
omzero connections request access --data '{"connection_slug": "tickets", "level": "read", "reason": "On-call"}'
omzero docs page-get 0193… --format markdown
omzero x assets list --status in_use --sort -updated_at
omzero x assets create --data @laptop.json
```

Mentions are commands too. `omzero mentions search` finds people, Docs pages and tasks to mention, and its `markup` column is the text to write; `omzero mentions notify` tells the people a text mentions:

```sh
omzero mentions search --q "ada l" --kinds person --limit 5
omzero mentions search --q plan --kinds doc --cursor <next_cursor>
omzero mentions search --q "east slab" --kinds task
omzero mentions notify --data '{"text": "@[Ada Lovelace](person:0193a8c4-…) please review", "url": "/docs/pages/0193b0c4-…", "title": "Q1 plan"}'
```

The answer to `people create` is the person without their roles; `omzero access user roles <id>` shows those. `people delete` and `people invite` take a person's id or any of their emails; the other people commands take the id, which `omzero people list --q <name or email>` finds. A person added without a password gets an invite link; `omzero people invite` makes a new one and prints it:

```sh
omzero people create --data '{"name": "Lin Example", "email": "lin@example.com", "invite": {"expires_in_days": 14}}'
omzero people invite lin@example.com
omzero people email add lin@example.com --data '{"email": "lin@home.example"}'
omzero people email primary lin@example.com lin@home.example
```

A first word alone lists its commands as a usage error, with exit code 2, as v0.2.5 did. `omzero people --help` lists them with exit code 0, even offline, from the cached command list:

```text
$ omzero people
error: unknown command `people`. Commands:
  people create                    Create an identity account and directory profile
  people deactivate                Deactivate a person and bundled service accounts
  people delete                    Delete a person, their account and their bundled service accounts
  people departments create        Create a department identity group and metadata row
  …
```

`omzero people --help` lists them as well, under a line that says what the module is.

The CLI caches the API description per server in `~/.cache/omegastar-zero/` for an hour. It fetches it again when a command is not found, so new config APIs and newly enabled modules show up on their own. `--refresh` forces a fresh copy. Help reads the cache too. If the server is down or refuses your key, `--help` uses the cached copy of any age. A note on stderr then says it may be out of date. With nothing cached it fails as any command does, and says how to reach a server.

## Tasks

`omzero tasks` holds the Tasks commands, and a task is named by its id or its ref:

```sh
omzero tasks projects
omzero tasks create <project id> --data '{"title": "Pour the slab", "due_date": "2026-12-20"}'
omzero tasks get OPS-12
omzero tasks update OPS-12 --data '{"status": "in-progress"}'
omzero tasks update OPS-12 --data '{"assignee_ids": ["0193a8c4-…", "0193a8d0-…"]}'
omzero tasks assignee-add OPS-12 0193a8d9-…
omzero tasks assignee-remove OPS-12 0193a8c4-…
omzero tasks comment OPS-12 --data '{"body": "@[Ada Lovelace](person:0193a8c4-…) can you look?"}'
omzero tasks mine --json
omzero tasks admin-status
```

A task can have several assignees: `assignee_ids` lists them in order and `assignee_id` is the first. Sending only `assignee_id` makes that person the only one. `omzero tasks mine` and `omzero tasks list <project id> --assignee_id <person id>` find a task for anyone on it.

Lists are pages: `--limit` takes up to 200 and `--cursor <next_cursor>` gets the next page. A project's task list holds at most 100 tasks to a page. A project key another project uses answers `409 project_key_taken`, and a label name the workspace has answers `409 label_exists`. `admin-status` and `admin-sync` need `tasks:admin`. [Tasks](../modules/tasks.md) says what the module does.

## The bundled services

The server runs Keycloak, Vaultwarden and Zulip itself, on [K3s](../k3s.md). These commands manage them:

| Command | MCP tool | Permission | What it does |
|---------|----------|------------|--------------|
| `omzero server runtime show` | `server_runtime_show` | `platform:read` | The runtime (`k3s`, with the namespace and credentials file), each service's health, URLs and pinned images, and the last rollout. |
| `omzero server runtime logs <service> [--container <name>] [--lines <n>]` | `server_runtime_logs` | `platform:admin` | The last lines a service wrote. The chat pod has the containers `zulip`, `zulip-redis`, `zulip-memcached` and `zulip-rabbitmq`. |
| `omzero server runtime reconcile` | `server_runtime_reconcile` | `platform:admin` | Applies the current settings and pinned images to every service: pulls the images, replaces only the services that differ, and waits until each is healthy. Data is kept. |
| `omzero server runtime restart <service>` | `server_runtime_restart` | `platform:admin` | Replaces one service with a fresh pod, keeping its data. |

`<service>` is `keycloak`, `vaultwarden` or `zulip`. `reconcile` and `restart` answer `202` at once and run in the background; `show` reports them under `rollout` as `running`, then `done` or `failed` with the reason. A rollout asked for while another runs waits for it and then runs, in the order asked; `show` lists the waiting ones under `rollout.queued`. The server also reconciles every service when it starts, so an upgrade to a release with new images rolls them out by itself.

```sh
omzero server runtime show
omzero server runtime logs zulip --container zulip-rabbitmq --lines 50
omzero server runtime restart vaultwarden
```

## Server updates

These commands update a server from the app's releases; [Updates](../admin/updates.md) says what happens on the server.

| Command | MCP tool | Permission | What it does |
|---------|----------|------------|--------------|
| `omzero server update status` | `server_update_status` | `platform:admin` | The version the server runs, the latest release with its notes link, whether the server may install it and why not, the last check, the update running or last run, and the settings. |
| `omzero server update check` | `server_update_check` | `platform:admin` | Looks for a new release now. |
| `omzero server update apply [--version <v>] [--no-wait] [--timeout <s>]` | `server_update_apply` | `platform:admin` | Installs the latest release: download, `SHA256SUMS`, switch, restart, and a rollback when the new version does not start. The command follows it through the restart and exits non-zero on a rollback; the tool answers `202` at once. |
| `omzero server update settings` | `server_update_settings` | `platform:admin` | How often the server checks, automatic installs, and the maintenance window. |
| `omzero server update settings set [--check on\|off] [--check-every-hours <1-24>] [--auto-install on\|off] [--window HH:MM]` | `server_update_settings_set` | `platform:admin` | Changes them; what you leave out stays. |

`apply` refuses with `409` and one of these codes:

| Code | Why |
|------|-----|
| `update_running` | An update runs. |
| `update_unavailable` | Nothing newer, or the check failed. |
| `update_manual` | A new major version, or a release marked for the installer. |
| `update_unsupported` | The server does not run from the installer's layout. |
| `update_version_changed` | `--version` is not the latest release. |

```sh
sudo omzero server update status
sudo omzero server update apply
omzero server update settings set --auto-install on --window 03:00
```

When a server is newer than the CLI, every command prints one line on standard error that says so; `omzero self-update` fixes it.

## Meetings

The `omzero meet` commands come from the [Meetings](../modules/meet.md) operations like any other module's:

```sh
omzero meet rooms-create --data '{"title": "Weekly review", "starts_at": "2026-12-18T15:00:00Z"}'
omzero meet rooms-list --status live
omzero meet join weekly-review-3f9a1c
omzero meet invite <id> --data '{"emails": ["ada@example.com"]}'
```

`join` prints your own link into the call, good for one hour; open it, do not share it. Admins turn meetings on and off with `omzero meet status`, `omzero meet enable [--data '{"turn": true}']` and `omzero meet disable`. Setting a domain with `omzero server domain set` turns meetings on as well, unless `--no-meetings` is given.

## Proxmox

The `omzero proxmox` commands come from the [Proxmox](../modules/proxmox.md) operations. Enroll a cluster with the command `enroll-code` prints, run as root on any of its nodes:

```sh
omzero proxmox enroll-code
omzero proxmox enroll-code --address 10.0.0.5     # the address the nodes reach the server at
omzero proxmox enroll-script                      # the script the nodes run, to read first
omzero proxmox host-list
omzero proxmox host-test <id>
omzero proxmox overview
omzero proxmox node get omzlab/pve-1
omzero proxmox guest-list --status running --q web
omzero proxmox history --target guest:omzlab/101 --timeframe week
omzero proxmox task-list --errors true
omzero proxmox task-log omzlab/pve-2 'UPID:pve-2:00006681:0001DFE0:6B22D524:vzdump:202:root@pam:'
omzero proxmox journal --node omzlab/pve-1 --lines 200
omzero proxmox alert-list
```

Ids take the slash as it is: `omzlab/pve-1` for a node, `omzlab/101` for a guest. `enroll-code`, `host-add`, `host-remove` and `settings-put` need `proxmox:admin`.

## Sidebar

`omzero ui sidebar …` reads and arranges the sidebar ([Sidebar](../modules/sidebar.md)). A layout is `{"pinned": [ids], "more": [ids]}` of module ids and sidebar group ids (space ids, such as `procure`).

| Command | Operation | What it does |
|---------|-----------|--------------|
| `omzero ui sidebar get` | `ui.sidebar_get` | The layout that applies to you and its `source`: `personal`, `default` or `built_in`. |
| `omzero ui sidebar default get` | `ui.sidebar_default_get` | The server default; unsaved, Tasks, Chat and Docs pinned. |
| `omzero ui sidebar default put --data <layout>` | `ui.sidebar_default_put` | Sets the server default. Admins only. |
| `omzero ui sidebar personal get` | `ui.sidebar_personal_get` | Your own layout; `saved` is `false` while you follow the default. |
| `omzero ui sidebar personal put --data <layout>` | `ui.sidebar_personal_put` | Sets your own layout, which always beats the default. |
| `omzero ui sidebar personal delete` | `ui.sidebar_personal_delete` | Drops your layout; you follow the default again. |

```sh
omzero ui sidebar get
omzero ui sidebar personal put --data '{"pinned": ["chat", "erp"], "more": ["tasks"]}'
omzero ui sidebar default put --data '{"pinned": ["tasks", "chat", "docs", "erp"]}'
omzero ui sidebar personal delete
```

## Worked example: Procurement

The Procurement add-on (module id `procure`) adds 214 generated commands under `omzero procure`. An admin installs it from the catalog:

```sh
omzero services catalog          # the add-ons this server offers
omzero modules install procure   # pulls its image and starts it
omzero modules get procure       # running, with its operations
```

The command words follow the operation ids:

| Operation id | Command |
|--------------|---------|
| `procure.requests.list` | `omzero procure requests list` |
| `procure.requests.create` | `omzero procure requests create --data …` |
| `procure.requests.approve` | `omzero procure requests approve <id> --data …` |
| `procure.purchase_orders.list` | `omzero procure purchase-orders list` |
| `procure.vendors.create` | `omzero procure vendors create --data …` |

A purchase request from draft to purchase order, each step under its own person's profile:

```sh
OMZ_PROFILE=riley omzero procure requests create --data '{"requestType": "purchase",
  "name": "Servo motors for the gripper rig", "vendorId": "0193…",
  "lines": [{"description": "Servo", "quantity": "6", "unitPrice": {"amount": "14.50", "currency": "USD"}}]}'
OMZ_PROFILE=riley omzero procure requests submit 0193…
OMZ_PROFILE=morgan omzero procure requests approve 0193… --data '{"comment": "looks fine"}'
# error: 403 forbidden: requests.approve needs procure:approve
OMZ_PROFILE=alex omzero procure requests list --view needs_my_approval
OMZ_PROFILE=alex omzero procure requests approve 0193… --data '{"comment": "Approved"}'
omzero procure purchase-orders list
OMZ_PROFILE=riley omzero notify inbox
```

A fresh install of the add-on comes with the request type `purchase` ("Purchase request"), so requesters can start before an admin sets anything up. Its one approval step is open to anyone holding `procure:approve`. An admin grants `procure:approve` on its own, or bundles it into a role:

```sh
omzero access roles create --data '{"name": "buyers", "permissions": ["procure:write", "procure:approve", "procure:buy"]}'
omzero access user roles set <user id> --data '{"roles": ["member", "buyers"]}'
```

## Sign

`omzero sign …` puts documents out for signature as the caller; the engine's audit trail names them. The [Sign module](../modules/sign.md) explains how it runs and the three kinds of link.

```sh
omzero sign info                                      # running?, public_url, email, what you may do
omzero sign documents-create --file file=@nda.pdf --title "Mutual NDA"
omzero sign recipients-set 7 --data '{"recipients": [{"name": "Bob Ray", "email": "bob@example.net", "role": "signer"}, {"name": "Dee Ko", "email": "dee@example.net", "role": "cc"}]}'
omzero sign fields-set 7 --data '{"fields": [{"recipient_email": "bob@example.net", "type": "signature", "page": 1, "x": 10, "y": 80, "width": 30, "height": 6}]}'
omzero sign documents-send 7 --data '{}'          # answers every recipient's signing_url
omzero sign documents-links 7                     # the signing links again, to paste anywhere
omzero sign documents-get 7                       # status, each recipient's status
omzero sign documents-audit 7
omzero sign documents-file 7 --kind signed > nda-signed.pdf
omzero sign documents-file 7 --kind certificate > nda-certificate.pdf
omzero sign shares-create 7 --data '{"expires_in_days": 14}'   # a link anyone can open to the signed PDF
omzero sign documents-void 8 --data '{"reason": "Wrong amount"}'
omzero sign templates-create --file file=@waiver.pdf
omzero sign templates-use 3 --data '{"recipients": [{"id": "12", "name": "Eve Park", "email": "eve@example.net"}], "send": true}'
omzero sign public-link-create 3 --data '{"recipient_id": "12"}'   # anyone with the link can sign
omzero sign nda-send mnda --data '{"counterparty_name": "Jordan Example", "counterparty_email": "jordan@example.com", "counterparty_company": "Example Corp"}'
omzero sign nda-preview nda --data '{}' > nda-preview.pdf
omzero sign admin install
omzero sign admin status
```

Lists are pages: `--limit` takes up to 100 and `--cursor <next_cursor>` gets the next page; `documents-list --status pending` filters. `404 sign_not_installed` means an admin has not installed Sign. `409 sign_not_draft`: the document was sent; void it and send a new one. `409 sign_not_completed`: the signed PDF and share links wait for every signature. `422 sign_invalid` names the wrong field.

## Drive

`omzero drive …` works with files as the caller; the file engine records the person behind each change. The [Drive module](../modules/drive.md) explains how it runs, sync apps, storage and backups.

```sh
omzero drive drives-list                              # your personal drive first, then shared drives
omzero drive folders-create --data '{"name": "Reports"}'
omzero drive files-upload --file file=@notes.txt --parent_id <folder id>     # up to 32 MiB
omzero drive files-upload --file file=@notes.txt --replace true              # same name: a new version
omzero drive items-list --parent_id <folder id>
omzero drive files-text <item id>
omzero drive files-content <item id> > notes.txt
omzero drive files-link <item id> --data '{}'         # a URL that works for 5 minutes, Range included
omzero drive items-update <item id> --data '{"name": "Q3 notes.txt"}'
omzero drive items-copy <item id> --data '{"parent_id": "<folder id>"}'
omzero drive shares-create <item id> --data '{"person_id": "0193a8c4-…", "role": "editor"}'
omzero drive links-create <item id> --data '{"role": "view", "password": "…", "expires_at": "2027-01-31T00:00:00Z"}'
omzero drive search --q census
omzero drive items-delete <item id>                   # to the trash
omzero drive trash-list personal
omzero drive trash-restore personal <entry id> --data '{}'
omzero drive trash-empty personal
omzero drive drives-create --data '{"name": "Field trials"}'
omzero drive app-tokens-create --data '{"label": "build server", "expires_in_days": 90}'
omzero drive admin-install --data '{"size_gib": 200}'
omzero drive admin-status
```

The words may also be separated by spaces, as in `omzero drive admin install`. `personal` in place of a drive id is your own drive.

A file over 32 MiB goes in chunks of up to 8 MiB, each at the upload's current offset:

```sh
upload=$(omzero drive uploads-create --data "{\"name\": \"survey.bin\", \"size\": $(stat -c %s survey.bin)}" | jq -r .id)
split -b 8M -d survey.bin part.
offset=0
for part in part.*; do
  offset=$(omzero drive uploads-put "$upload" --offset "$offset" --file "chunk=@$part" | jq -r .offset)
done
omzero drive uploads-get "$upload"                    # done: true, item: the new file
```

An upload that stopped picks up at the offset `uploads-get` answers; `uploads-cancel` drops it, and an unfinished one goes a day after its last chunk.

Every Drive command:

| Command | What it does |
|---------|--------------|
| `omzero drive admin-disable` | Turn Drive's engine off |
| `omzero drive admin-enable` | Turn Drive's engine on |
| `omzero drive admin-install` | Install Drive; it runs in the background |
| `omzero drive admin-purge` | Delete Drive and every file for good |
| `omzero drive admin-quota-get <person>` | A person's quota |
| `omzero drive admin-quota-set <person>` | Set a person's quota |
| `omzero drive admin-reconfigure` | Apply the domain and settings again |
| `omzero drive admin-remove` | Remove Drive's engine, keeping the files |
| `omzero drive admin-secret-rotate` | Rotate Drive's sign-in secret |
| `omzero drive admin-settings-get` | Drive's settings |
| `omzero drive admin-settings-set` | Change Drive's settings |
| `omzero drive admin-status` | Drive's engine and storage |
| `omzero drive admin-sync` | Re-apply sign-in clients, roles and people |
| `omzero drive app-tokens-create` | Make an app token for command-line sync |
| `omzero drive app-tokens-delete <token>` | Delete an app token |
| `omzero drive app-tokens-list` | List your app tokens |
| `omzero drive comments-create <id>` | Comment on a file or folder |
| `omzero drive comments-delete <id> <comment>` | Delete a comment |
| `omzero drive comments-list <id>` | List comments on a file or folder |
| `omzero drive comments-update <id> <comment>` | Edit your comment |
| `omzero drive drives-create` | Create a shared drive |
| `omzero drive drives-delete <drive>` | Delete a shared drive for good |
| `omzero drive drives-get <drive>` | Get a drive |
| `omzero drive drives-list` | List your drives |
| `omzero drive drives-update <drive>` | Rename a shared drive or change its quota |
| `omzero drive events` | Follow changes as server-sent events |
| `omzero drive files-content <id>` | Download a file |
| `omzero drive files-download <token>` | Download through a short-lived link |
| `omzero drive files-link <id>` | Get a short-lived download link |
| `omzero drive files-replace <id>` | Replace a file's content |
| `omzero drive files-text <id>` | Read a text file |
| `omzero drive files-upload` | Upload a small file |
| `omzero drive folders-create` | Create a folder |
| `omzero drive handovers-assign <handover>` | Hand a deleted person's files to someone |
| `omzero drive handovers-delete <handover>` | Delete a deleted person's files for good |
| `omzero drive handovers-list` | List files you received from deleted people |
| `omzero drive items-copy <id>` | Copy a file or folder |
| `omzero drive items-delete <id>` | Move a file or folder to the trash |
| `omzero drive items-get <id>` | Get a file or folder |
| `omzero drive items-list` | List a folder |
| `omzero drive items-update <id>` | Rename or move a file or folder |
| `omzero drive links-create <id>` | Make a public link |
| `omzero drive links-delete <id> <link>` | Delete a public link |
| `omzero drive links-list <id>` | List an item's public links |
| `omzero drive links-update <id> <link>` | Change a public link |
| `omzero drive live-base <id>` | The content a file's live room is built on |
| `omzero drive live-save <id>` | Save a file open in an editor now |
| `omzero drive members-add <drive>` | Add a person or group to a shared drive |
| `omzero drive members-list <drive>` | List the members of a shared drive |
| `omzero drive members-remove <drive> <member>` | Remove a member from a shared drive |
| `omzero drive members-update <drive> <member>` | Change a member's role or expiry |
| `omzero drive previews-get <id>` | Get a preview image |
| `omzero drive public-content <token>` | Download through a public link |
| `omzero drive public-get <token>` | Open a public link |
| `omzero drive public-upload <token>` | Upload through a public link |
| `omzero drive quota-get` | Your personal drive's quota |
| `omzero drive search` | Search files by name and content |
| `omzero drive shared-list` | List what others shared with you |
| `omzero drive shares-create <id>` | Share a file or folder with a person or group |
| `omzero drive shares-delete <id> <share>` | Stop sharing with a person or group |
| `omzero drive shares-list <id>` | List who an item is shared with |
| `omzero drive shares-update <id> <share>` | Change a share's role or expiry |
| `omzero drive sync-get` | How to connect the desktop and phone apps |
| `omzero drive trash-delete <drive> <entry>` | Delete one item from the trash for good |
| `omzero drive trash-empty <drive>` | Empty a drive's trash |
| `omzero drive trash-list <drive>` | List a drive's trash |
| `omzero drive trash-restore <drive> <entry>` | Restore from the trash |
| `omzero drive uploads-cancel <upload>` | Cancel an upload |
| `omzero drive uploads-create` | Start a large or resumable upload |
| `omzero drive uploads-get <upload>` | Get an upload |
| `omzero drive uploads-list` | List your unfinished uploads |
| `omzero drive uploads-put <upload>` | Send the next chunk of an upload |
| `omzero drive versions-content <id> <version>` | Download a version |
| `omzero drive versions-list <id>` | List a file's versions |
| `omzero drive versions-restore <id> <version>` | Restore a version |

Lists are pages: `--limit` takes up to 200 and `--cursor <next_cursor>` gets the next page. `404 drive_not_installed` means an admin has not installed Drive, and `409 drive_off` that it is turned off. `403 drive_denied` means the engine refuses the change for you. `409 already_exists` means the name is taken (send `--replace true` to upload a new version), and `413 drive_too_large` that the file needs an upload session. `omzero people delete <person> --receiver <person>` picks who receives a deleted person's files.

## Expenses

`omzero expenses …` adds, reads and pays back expenses. The [Expenses module](../modules/expenses.md) explains receipts, policies and the CSV columns.

```sh
omzero expenses create --data '{"merchant": "Example Cafe", "amount": "18.40", "currency": "USD", "category": "Meals"}'
omzero expenses receipts add <id> --data '{"name": "receipt.pdf", "data": "JVBERi0x..."}'
omzero expenses list --month 2026-03 --status to_reimburse     # items and totals by currency
omzero expenses export --month 2026-03
omzero expenses import template
omzero expenses import --data '{"csv": "..."}'
omzero expenses reimburse <id> --data '{"provider": "manual", "reference": "TRF-1042"}'
omzero expenses policy set --data '{"currency": "USD", "receipt_required_above": "25.00", "categories": []}'
omzero expenses reading set --data '{"api_key": "your-anthropic-api-key"}'
omzero expenses reading test --data '{}'
```

## ERP

`omzero erp …` works the books as the caller. The ERP records whoever owns the profile's key as the owner, submitter or payer. It refuses what their `erp:*` permissions and ERPNext roles do not allow. The [ERP module](../modules/erp.md) explains how it runs.

```sh
omzero erp info                                   # the company, your ERP user and roles, what you may do
omzero erp suppliers-create --data '{"name": "Mesa Thermal", "email": "ap@mesa.example"}'
omzero erp items-create --data '{"code": "MEDIA-1", "name": "Ceramic media, 1 t bag", "rate": "1890", "is_stock_item": false}'
omzero erp pos-create --data '{"supplier": "Mesa Thermal", "required_by": "2027-01-05", "lines": [{"item": "MEDIA-1", "qty": 12}]}'
omzero erp pos-submit --id PUR-ORD-2026-00001
omzero erp bills-create --data '{"from_po": "PUR-ORD-2026-00001", "bill_no": "MESA-1001", "due_date": "2027-01-15"}'
omzero erp bills-submit --id ACC-PINV-2026-00001
omzero erp bills-pay --id ACC-PINV-2026-00001 --data '{"reference": "WIRE-117"}'   # without amount, what is outstanding
omzero erp approvals-list
omzero erp approvals-act --doctype purchase_order --id PUR-ORD-2026-00002 --data '{"action": "Approve"}'
omzero erp reports-list
omzero erp reports-run --name "Accounts Payable" --data '{"filters": {"supplier": "Mesa Thermal"}}'
omzero erp links-create --doctype purchase_order --id PUR-ORD-2026-00002 --data '{"kind": "chat", "target": "stream/general/topic/welcome", "title": "#general > welcome"}'
```

A line without a rate takes the item's price. Money is `{amount, currency}` with the amount as a decimal string. Lists answer `{items, next_cursor}`; pass `--cursor` for the next page.

The answers to look for:

- `404 erp_not_installed`: no books yet; an admin runs `omzero erp admin install` (see [Install](../modules/erp.md#install)). The admin commands are `omzero erp admin …`.
- `403 forbidden`: the caller has no `erp:*` permission for this, or the books refuse it for their ERPNext role.
- `422 erp_invalid`: `error.fields` names each wrong field, such as `{"lines": "needs at least one line"}`. The books' own refusals, such as paying a draft bill, come back the same way with their message.
- `409 erp_conflict`: someone changed the document meanwhile; read it again. `409 already_exists`: a record with that name exists.

Backups of the books are `omzero services backup --id erp` and `omzero services restore --id erp --data '{"file": "…"}'`, with `erp:admin`. `omzero services backups-list` lists the backups kept on the server and `omzero services backup-delete --id erp --file <file>` deletes one.

## Raw requests

`omzero api` sends any method to any path with the profile's credentials:

```sh
omzero api GET /api/me
omzero api GET '/api/v1/people?q=ada'
omzero api PATCH /api/modules/docs --data '{"enabled": true}'
omzero api POST /api/v1/platform/apis --data @assets.json
omzero api POST /api/v1/people/<id>/photo --file file=@me.jpg
omzero api POST /api/v1/chat/user_uploads --file file=@plan.pdf
```

`--file <field>=@<path>` sends a multipart form with that file, as the generated upload commands do; repeat it for more files, and add text fields with `--field <name>=<value>`. `--data` cannot be combined with them.

## Server administration

`omzero server` changes how a set-up server is reached. Each command is one operation of the server API (`contract/server-api.md`) and needs an admin.

| Command | Operation | What it does |
|---------|-----------|--------------|
| `omzero server domain show` | `server.domain.show` | Domain, certificate status, issuer and expiry, Google redirect URI, service hosts. |
| `omzero server domain check <domain>` | `server.domain.check` | Read-only preflight: DNS against the server's addresses, port 443, advice. |
| `omzero server domain set <domain> [--skip-checks] [--no-meetings] [--no-wait]` | `server.domain.set` | Sets or changes the domain without a restart; waits for the certificate and the services. |
| `omzero server domain remove [--no-wait]` | `server.domain.remove` | Back to the address and the pinned certificate. |
| `omzero server certificate set --cert <pem> --key <pem>` | `server.certificate.set` | Serves your own certificate for the names it covers. |
| `omzero server certificate remove` | `server.certificate.remove` | Stops using it. |
| `omzero server certificate rotate-pinned` | `server.certificate.rotate_pinned` | Replaces the pinned self-signed certificate and updates the profile it ran with; other paired clients must pair again. |
| `omzero server google set --client-id <id>` | `server.google.set` | Turns Google sign-in on; the secret comes from `--client-secret`, `OMZ_GOOGLE_CLIENT_SECRET` or standard input. |
| `omzero server google remove` | `server.google.remove` | Turns it off. |
| `omzero server hostnames list` | `server.hostnames.list` | Services with a host of their own. |
| `omzero server hostnames set <service> --prefix <label> --upstream <host:port> [--port <n>]` | `server.hostnames.set` | Serves a service at `<prefix>.<domain>` and on a dedicated port. |
| `omzero server hostnames remove <service>` | `server.hostnames.remove` | Stops serving it there. |

```sh
omzero server domain check work.example.com
omzero server domain set work.example.com
OMZ_GOOGLE_CLIENT_SECRET='…' omzero server google set --client-id 1234-abc.apps.googleusercontent.com
omzero server hostnames set erp --prefix erp --upstream 10.0.0.5:8080
omzero --json server domain show | jq .certificate
```

`check` prints what to fix in plain words, and `set` refuses with the same advice (`409 domain_not_ready`) until the check passes. After a change, `set` and `remove` print `waiting: …` lines on standard error until the certificate and the services are ready. Then they print the new state. `--timeout <seconds>` caps the wait; the default is 180 seconds. The exit status is 1 when `check` finds the domain not ready, or when the change ends with a certificate or service error.

A profile saved for the server's address follows the server to its domain. Once the domain has a certificate the system trusts, the next command rewrites the profile's URL to `https://<domain>` and drops the pinned fingerprint. It says so on standard error.

### On the server, as root

Root on the VM runs every command without signing in, through local root access: `sudo omzero server domain set work.example.com` works even when no admin can sign in. `omzero` reads the local admin token the daemon writes to `/var/lib/omegastar-zero/local-admin.token` and calls the server over `127.0.0.1` with the pinned certificate. It does this on its own when run as root on the VM, unless `OMZ_URL` or `OMZ_PROFILE` names another server; `--local` or `OMZ_LOCAL=1` asks for it explicitly. The audit log records these changes as `local_root`.

## Credentials the CLI sends

The CLI sends the profile's API key, else its app session, else its setup token while setup is not finished. With local root access it sends `Authorization: Local <token>` instead. Each request goes over HTTPS; with a fingerprint in the profile, the CLI accepts only the certificate whose SHA-256 matches it.

## Docs

Every Docs operation is a command under `omzero docs`, made from its operation id: `docs.page_get` is `omzero docs page get <id>`, and `omzero docs page-get <id>` works too. Path parameters come first, in the order of the route. Query parameters are options, a JSON body goes in `--data` (text, or `@file`), and an upload takes `--file file=@path`. The commands appear once the Docs module is on. [MCP](mcp.md#docs) lists all 82 operations with their commands and tools.

A worked sequence, run with a person's API key:

```sh
omzero docs me get                                   # your person, principals and personal space, e.g. ~ana
omzero docs space create --data '{"key":"ENG","name":"Engineering"}'
omzero docs page create --data '{"space_key":"~ana","title":"Notes","content":"# Hi\n\n@[Bo Li](person:0193…)","format":"markdown"}'
omzero docs page get 0194… --format markdown        # blocks with <!-- b:ID --> markers, and content_rev
omzero docs page ops 0194… --data '{"base_rev":3,"ops":[{"op":"replace","block_id":"b7Kq","markdown":"Updated"}]}'
omzero docs page move 0194… --data '{"space_key":"ENG","parent_id":null}'
omzero docs comment create 0194… --data '{"body":"Can you check this, @[Bo Li](person:0193…)?"}'
omzero docs space access get ENG                     # grants and the etag to send back
omzero docs space access update ENG --data '{"if_match":"…","grants":[{"principal":"everyone","level":"view"},{"principal":"team:0192…","level":"edit"},{"principal":"person:0193…","level":"admin"}]}'
omzero docs search --q "release checklist" --limit 20
```

More that agents use often:

```sh
omzero docs page content put 0194… --data '{"base_rev":4,"format":"markdown","content":"# Notes\n\nAll new text"}'
omzero docs page copy 0194… --data '{"space_key":"ENG","include_children":true,"dry_run":true}'
omzero docs revisions list 0194…
omzero docs revision diff 0194… 3
omzero docs attachment upload 0194… --file file=@diagram.png
omzero docs principals list --q bo --kinds person
omzero docs page export 0194… --format markdown
omzero docs trash list --space ENG
```

Notes:

- `page ops` and `page content put` answer `409 docs_stale_rev` when someone changed the page after you read it. Read it again with `page get` and retry with the new `content_rev`. `page content put` on a page with content needs `base_rev`, or `"overwrite": true` to replace it blind.
- `space access update` and `page access update` replace the whole grant list. Levels are `view`, `comment`, `edit` and `admin`. One admin grant must stay, and it must cover you.
- `space delete ENG --confirm ENG` deletes a space. A server admin can bring it back with `space restore ENG`.
- A raw `PUT /api/v1/docs/pages/{id}` answers `405`. Use `page content put` for content and `page update` (a `PATCH`) for the title, icon, width and status.
- Lists answer `next_cursor`; pass it back as `--cursor` for the next page. `--json` prints the raw answer.
