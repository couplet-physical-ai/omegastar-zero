# CLI golden files

`omzero` v0.2.5 at commit `61a8e5f` was run once per case as a debug build. `index.json` lists every case, sorted by id:

```json
{"id": "help--modules-list", "args": ["modules", "list", "--help"], "env": {}, "needs": "none",
 "exit": 0, "stdout": "help--modules-list.out", "stderr": "help--modules-list.err",
 "files": {"<home>/…": "…"}}
```

- `args`: the arguments after `omzero`. `env`: variables on top of the base environment below.
- `exit`: the exit code (0 ok, 1 runtime error, 2 usage error).
- `stdout`, `stderr`: the normalized output, byte for byte after normalization (an empty file means no output).
- `files` (only on some cases): files to create before the run, path → content. Placeholders apply to paths and contents.
- `needs`: `none` runs anywhere. `server` needs a running, set-up server (see below).
- The `requires: "no-installation"` property applies to `machine--`, `local--` and `live-call--status`, which expect no Omegastar Zero server on the machine running the case. Output reports the host's systemd unit and local server. If `/etc/omegastar-zero/server.toml` or `/etc/systemd/system/omegastar-zero.service` exists, the checker skips the cases and explains why.
- `fixtures.json` lists the API requests that make the data some `live-call--` cases read (see Fixtures below). A case that names `<fixture:NAME>` anywhere needs them.
- `unordered: true` applies to `live-call--people-list` and `live-call--people-list-json`. The server sorts people by id, but the identity provider assigns random ids. The relative order of two people can differ between servers. The checker sorts table rows after the header or the JSON `items` before comparing stdout. Content stays exact.

## Running a case

For each case, the checker must:

1. Make a fresh scratch directory with two empty subdirectories, `<home>` and `<config>`. Nothing is shared between cases, so no profile file and no OpenAPI cache (`<home>/.cache/omegastar-zero/`) is left over from an earlier case.
2. Create the case's `files`, after replacing the placeholders.
3. Run `omzero <args…>` with exactly this environment, cwd `<home>`, stdin `/dev/null`, stdout and stderr captured as pipes (not a terminal):

   ```sh
   env -i HOME=<home> PATH=/usr/bin:/bin XDG_CONFIG_HOME=<config> COLUMNS=100 NO_COLOR=1 TERM=dumb \
     <case env…> omzero <args…> </dev/null
   ```

   No `RUST_LOG`, `OMZ_*` or `XDG_CACHE_HOME` other than the ones the case sets.
4. Normalize stdout and stderr with the rules below. Then compare them and the exit code with the golden, per case kind. See `bun tests/parity/check.ts --help`, "How things compare".

Placeholders in `args`, `env` and `files` are replaced before the run:

| Placeholder | Value |
|-------------|-------|
| `<home>`, `<config>` | the case's scratch `HOME` and `XDG_CONFIG_HOME` |
| `<version>` | the version of the `omzero` under test (in `files` only: `machine--self-update-latest` serves a release with the CLI's own version) |
| `<url>` | the live server's base URL, `https://127.0.0.1:<port>` |
| `<fingerprint>` | the live server's certificate SHA-256, lowercase hex |
| `<api_key>` | an admin's personal API key on the live server |
| `<server_config>` | the live server's `server.toml` (readable by the user running the checker) |
| `<uuid>` (in `args`) | any valid id that names nothing; the checker uses `01900000-0000-7000-8000-000000000000` |
| `<fixture:NAME>` | the value `fixtures.json` captured as `NAME` on the live server, such as the id of the page it made |

## Cases

| Prefix | Count | What |
|--------|------:|------|
| `help--`, `help-short--`, `help-cmd--`, `help-sub--` | 272 | `<cmd> --help`, `<cmd> -h`, `help <cmd>`, `<group> help` and `<parent> help <child>` for the root and every command and nested subcommand, including the hidden `update-finish` |
| `version--` | 4 | `--version`, `-V`, `version`, `--json version` |
| `err--` | 78 | clap errors: no arguments, unknown commands and flags, missing subcommands and arguments, bad values, conflicts, `--profile` (not a flag of `omzero`) |
| `noprofile--` | 55 | every client command with no profile file and no `OMZ_URL` |
| `profile-unknown--`, `profile-nocurrent--`, `profile-file--` | 24 | `OMZ_PROFILE` naming a missing profile, a profile file with no current profile, a sample profile file (`profile list/show/use/remove`, `mcp config`), a malformed file |
| `unreachable--`, `badurl--`, `badfingerprint--`, `empty-env--` | 36 | `OMZ_URL` at `127.0.0.1:1` (nothing listens), malformed `OMZ_URL`, malformed `OMZ_FINGERPRINT`, `mcp config` snippets |
| `args--` | 38 | argument checks before or without a request: `api --data/--field/--file`, module ids and secret names, manifest files, pairing codes, `login` variants |
| `local--` | 5 | `--local` / `OMZ_LOCAL=1` with no server on the machine |
| `machine--` | 21 | `pair`, `status`, `install`, `serve`, `update-finish`, `self-update` unprivileged with no installation (see Skipped) |
| `live-module--` | 37 | `needs: server`: `omzero <prefix> --help` (the generated command listing) for every operation-id prefix, e.g. `people`, `x`, `x parity-sample`, `server runtime`, `hello` |
| `live-op--` | 457 | `needs: server`: `omzero <operationId words> --help` for each of the 455 operations of the live server's `/api/openapi.json` (the id split on `.`), plus two spelling variants. Operations under `setup` and the built-in `server` subcommands are not reachable as generated commands: their golden is the clap error |
| `live-call--` | 42 | `needs: server`: representative calls (below) |
| `live--` | 2 | `needs: server`: `--help` with a server configured (generated commands are not listed) |

## `needs: server` cases

The cases ran against a live v0.2.5 server. `omzero setup` configured it for admin `admin@example.com`, named `Ada Example`, and member `member@example.com`, named `Sam Member`. Every built-in module was enabled. The config API `parity-sample` came from `../config-api-sample.json` and had no records. The service module `hello` came from `examples/hello-service`; it used version 0.1.0 and had no greetings. No domain was configured, and Google sign-in was off. This state matches `../openapi.json`.

The cases' `env` names the server with `OMZ_URL=<url>`, `OMZ_FINGERPRINT=<fingerprint>`, and `OMZ_API_KEY=<api_key>`. No profile file is used. `OMZ_CONFIG=<server_config>` is used for commands that act on the server on this machine, namely `status`, `pair`, and `--local …`. These commands need the server on the same machine. Its data directory must be readable, and `systemctl` must be on `PATH`. `omegastar-zero.service` is not a unit there, so the result is `service:  inactive`.

The representative calls create, change, and delete nothing. They include `status`, `pair`, `--local modules list`, and `--local api GET /api/modules`.

They also include `modules list` in human and `--json` forms, `modules get hello`, and `modules get nope`, which returns 404. They include `api GET /api/modules` in human and `--json` forms. They include `api` on a missing route and a missing person, both returning 404. They include `people list` in human and `--json` forms, `x parity-sample list --json`, and `hello greetings_list`.

Six calls read data the fixtures make: `keys list`, `tasks list PAR` and `docs page get <fixture:page_id> --format markdown --visit false`, each in human and `--json` forms. They were recorded on 2026-12-20 from a v0.2.5 release binary, against a fresh server in the state above, after the fixture requests. Their outputs are the recording, normalized by the checker's own rules.

Other calls include `people get` and `x parity-sample get` on a nonexistent id, both returning 404. They include a missing path parameter, a missing required query parameter for `tasks search`, and a missing body for `people create`. They include an unknown option, an extra word, and `--data` on a GET. They include an unknown verb, an unknown module, `setup status`, `account show`, `server domain show`, `server hostnames list`, and `server update settings`. The calls also include `admin reset-password` for an unknown email, a wrong API key, no API key, a wrong pinned fingerprint, and no pin.

## Normalization

Apply these rules to stdout and stderr, in order. Also apply them to `args` and `env` values that held stdout or stderr:

1. `<scratch>/config` → `<config>`, `<scratch>/home` → `<home>` (the case's own scratch paths).
2. For cases needing a server, normalize the API key to `<api_key>`. Normalize the server's `server.toml` path to `<server_config>` and its `data_dir` to `<server_data>`. Normalize the base URL to `<url>`. Normalize the fingerprint to `<fingerprint>`, whether it is lowercase hex or `AB:CD:…` in upper or lower case.
3. `live-call--` only: these are facts about the server's environment in real answers. Replace the database name, which is also the role name, as a whole word with `<database>`. Replace `PostgreSQL <digits and dots>` with `PostgreSQL <pg_version>`. Replace every IPv4 address except `127.*`, `0.*`, and the documentation ranges `192.0.2.*`, `198.51.100.*`, and `203.0.113.*` with `<ip>`.
4. Cases that use fixtures: each value a fixture request captured → `<fixture:NAME>`, the longest value first. This runs before the id rules, so the admin's id reads `<fixture:person_id>` and not `<uuid>`.
5. UUIDs (`8-4-4-4-12` hex) → `<uuid>`.
6. RFC 3339 timestamps (`YYYY-MM-DD[T ]HH:MM:SS[.fraction][Z|±HH[:]MM]`) → `<timestamp>`.
7. The CLI version `0.2.5` and the tested binary's own version become `<version>` when they are not part of a longer version. No digit or dot plus digit may appear on either side. A sentence-ending dot after the version is fine.

The CLI computes table column widths from raw values. Padding next to `<uuid>` and `<timestamp>` therefore keeps the raw width. Those widths are 36 and, for chrono's microsecond timestamps, 27 characters.

The golden includes error texts from the HTTP, TLS, and TOML libraries as v0.2.5 prints them. One example is `error sending request for url (…): client error (Connect): tcp connect error: Connection refused (os error 111)`. Other examples are `builder error: relative URL without a base` and `invalid peer certificate: UnknownIssuer`. TOML parse errors include their caret lines.

Two captures of every case gave identical normalized output.

## Fixtures

`fixtures.json` is an ordered list of requests. Each has a `method`, a `path`, an optional JSON `body` and a `capture` object that names values of the JSON answer by JSON pointer:

```json
{"method": "POST", "path": "/api/v1/tasks/projects/PAR/tasks",
 "body": {"title": "Parity task", "assignee_id": "<fixture:person_id>"}, "capture": {"task_id": "/id"}}
```

The first request reads the admin's id (`person_id`). The others make the project `PAR` (`project_id`), a task assigned to the admin (`task_id`) and a markdown page in the admin's own space (`page_id`). A request may use the values of earlier ones in its path and body.

A request may capture nothing: `GET /api/v1/docs/me` is there for its effect, since it makes the admin's own space on first read. `wait_seconds` asks again every 3 s while the answer is 503, up to that many seconds. The two tasks requests wait so, because the task engine starts in the background after setup.

The checker makes the requests once per run with the run's own server access: the URL, the admin's API key and the certificate pin of `--live` or `--server-profile`. It does so before the first case or MCP frame scenario that names a fixture, and `--cli` and the frame replay share the result. A run without a server skips those cases, as it skips every `needs: server` case. A request that fails, or an answer without its value, fails every case and scenario that needs the value. The checker reports them as could not run, which fails the check. Cases that name no fixture run as before.

The requests make data, so they need a fresh server. On a server that already has the project `PAR` they fail with 409.

## Skipped, and why

- `serve` with a valid or missing config starts the daemon. It binds a port and writes its data directory. Only a malformed config is captured.
- `install` as root, `status --watch` or `install --watch` as root, and `update-finish` with a real job change the machine. They affect systemd units, `/etc`, `/var/lib`, and releases. Only unprivileged refusals and missing or malformed job files are captured.
- `self-update` without `--check` against a newer release or the default release source would download over the network and replace the binary. Captures use `OMZ_RELEASE_BASE`/`OMZ_RELEASE_API` pointing at local `file://` fixtures or an unreachable address.
- `login`, `setup pair`/`database`/`domain`/`sso`/`admin`, `account password`, and `account passkeys add/rename/delete` change server state. So do `admin reset-password`/`clear-passkeys` for a real account and `modules install/update/enable/disable/secret/remove`.
- `server domain set/remove/check`, `server certificate …`, `server google …`, and `server hostnames set/remove` change server state.
- `server update check/apply`, `server update settings set`, and every generated create/update/delete operation against the live server also change server state. These commands are captured without a server and with their argument checks only. The no-server cases use no profile or an unreachable address.
- `mcp` over stdio against the live server is described in `../mcp-tools.json`. Here only `mcp` with empty stdin and `mcp config` are captured.
- `server runtime show`, `server update status`, and `modules logs` return answers that change from run to run. Examples include pod states, release checks, and log lines. Their help and no-server errors are captured.
- Interactive prompts are not run because stdin is never a terminal. `args--login-no-password` captures the non-interactive refusal: `Password needed: pass --password`. The certificate-trust prompt for `login` is different. It requires a reachable server with an untrusted certificate and would save a profile, so it is not captured.
