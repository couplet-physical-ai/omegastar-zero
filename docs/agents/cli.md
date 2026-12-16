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
| `omzero modules list\|get\|install\|update\|enable\|disable\|secret\|remove\|logs` | Your computer | Manages [service modules](../build/service.md): `install` takes a manifest file, a manifest URL or an image. |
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

```sh
omzero people list --q ada --limit 5
omzero people get 0193a8c4-7b1e-7c4a-9d2f-5be0c1a2f3d4
omzero people update 0193a8c4-… --data '{"title": "Staff engineer"}'
omzero connections request-access --data '{"connection_slug": "tickets", "level": "read", "reason": "On-call"}'
omzero docs page-get 0193… --format markdown
omzero x assets list --status in_use --sort -updated_at
omzero x assets create --data @laptop.json
```

Mentions are commands too. `omzero mentions search` finds people and Docs pages to mention, and its `markup` column is the text to write; `omzero mentions notify` tells the people a text mentions:

```sh
omzero mentions search --q "ada l" --kinds person --limit 5
omzero mentions search --q plan --kinds doc --cursor <next_cursor>
omzero mentions notify --data '{"text": "@[Ada Lovelace](person:0193a8c4-…) please review", "url": "/docs/pages/0193b0c4-…", "title": "Q1 plan"}'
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

## Docs

Every Docs operation is a command under `omzero docs`, made from its operation id: `docs.page_get` is `omzero docs page get <id>`, and `omzero docs page-get <id>` works too. Path parameters come first, in the order of the route. Query parameters are options, a JSON body goes in `--data` (text, or `@file`), and an upload takes `--file file=@path`. The commands appear once the Docs module is on. [MCP](mcp.md#docs) lists all 80 operations with their commands and tools.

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
