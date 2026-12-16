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
| `omzero login` | Your computer | Signs in with email and password and saves a profile with a new personal API key. |
| `omzero profile list\|use\|show\|remove` | Your computer | Manages saved servers. |
| `omzero setup pair\|database\|domain\|sso\|admin\|status` | Your computer | Walks a new server through setup. See [Install](../install.md). |
| `omzero api <METHOD> <PATH>` | Your computer | Sends one request to any path. |
| `omzero <tag> <op> …` | Your computer | Any operation of the API, generated from `/api/openapi.json`. |
| `omzero modules list\|get\|install\|update\|enable\|disable\|secret\|remove\|logs` | Your computer | Manages [service modules](../build/service.md): `install` takes a manifest file, a manifest URL, an image or the id of an add-on from `omzero services catalog`. |
| `omzero mcp` | Your computer | A stdio MCP server forwarded to the server's `/mcp`. See [MCP](mcp.md). |
| `omzero mcp config` | Your computer | Prints MCP client configuration for the current profile. |
| `omzero install` | The VM, as root | Installs or upgrades the server. |
| `omzero pair` | The VM, as root | Prints the pairing code while setup runs. |
| `omzero status` | The VM, as root | Shows the service, version, certificate fingerprint and setup steps. |
| `omzero serve` | The VM | Runs the daemon; the systemd unit calls it. |
| `omzero version` | Anywhere | Prints the version. |

`--json` on any command prints the server's raw JSON instead of a table.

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

```sh
omzero profile list          # * marks the current profile
omzero profile use lab
omzero profile show          # secrets shortened
omzero profile remove lab
```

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

## Generated commands

Every operation in `/api/openapi.json` is a command. Its words come from the operation id: `people.list` is `omzero people list`, `people.teams_create` is `omzero people teams-create` (or `teams_create`), and the config API operation `x.assets.create` is `omzero x assets create`.

```text
omzero <words of the operation id> [path parameters…] [--<parameter> <value>]… [--data <json>|@<file>]
```

- **Path parameters** follow the words, in the order they appear in the path.
- **Query parameters** are options: `--q ada --limit 5`. Values that are not strings in the schema are parsed as JSON, so `--active false` sends a boolean.
- **The request body** is `--data` with inline JSON, or `--data @file.json` to read a file.
- An operation without a request body ignores `--data '{}'`, and refuses any other `--data` with a message that it takes none.

```sh
omzero people list --q ada --limit 5
omzero people get 0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4
omzero people update 0193a8c4-… --data '{"title": "Staff engineer"}'
omzero connections request-access --data '{"connection_slug": "tickets", "level": "read", "reason": "On-call"}'
omzero docs page-get 0193… --format markdown
omzero x assets list --status in_use --sort -updated_at
omzero x assets create --data @laptop.json
```

Type a first word alone to list its commands:

```text
$ omzero people
error: unknown command `people`. Commands:
  people create                    Create an identity account and directory profile
  people deactivate                Deactivate a person and bundled service accounts
  people departments create        Create a department identity group and metadata row
  …
```

The CLI caches the API description per server in `~/.cache/omegastar-zero/` for an hour, and fetches it again when a command is not found, so new config APIs and newly enabled modules show up on their own. `--refresh` forces a fresh copy.

## Worked example: Procurement

The Procurement add-on (module id `procure`) adds 199 generated commands under `omzero procure`. An admin installs it from the catalog:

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
omzero access roles-create --data '{"name": "buyers", "permissions": ["procure:write", "procure:approve", "procure:buy"]}'
omzero access user-roles-set <user id> --data '{"roles": ["member", "buyers"]}'
```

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

## Credentials the CLI sends

The CLI sends the profile's API key, else its app session, else its setup token while setup is not finished. Each request goes over HTTPS; with a fingerprint in the profile, the CLI accepts only the certificate whose SHA-256 matches it.
