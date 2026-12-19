# CLI golden files

`omzero` v0.2.5 (`61a8e5f`, debug build) run once per case. `index.json` lists every case, sorted by id:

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
4. Normalize stdout and stderr with the rules below, then compare them and the exit code with the golden.

Placeholders in `args`, `env` and `files` are replaced before the run:

| Placeholder | Value |
|-------------|-------|
| `<home>`, `<config>` | the case's scratch `HOME` and `XDG_CONFIG_HOME` |
| `<version>` | the version of the `omzero` under test (in `files` only: `machine--self-update-latest` serves a release with the CLI's own version) |
| `<url>` | the live server's base URL, `https://127.0.0.1:<port>` |
| `<fingerprint>` | the live server's certificate SHA-256, lowercase hex |
| `<api_key>` | an admin's personal API key on the live server |
| `<server_config>` | the live server's `server.toml` (readable by the user running the checker) |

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
| `live-call--` | 36 | `needs: server`: representative calls (below) |
| `live--` | 2 | `needs: server`: `--help` with a server configured (generated commands are not listed) |

## `needs: server` cases

They ran against a live v0.2.5 server set up with `omzero setup` as admin `admin@example.com` (name `Ada Example`),
a member `member@example.com` (`Sam Member`), every built-in module enabled, the config API `parity-sample`
(created from `../config-api-sample.json`, no records) and the service module `hello` (`examples/hello-service`,
version 0.1.0, no greetings), no domain, Google sign-in off. The state is that of `../openapi.json`.

Their `env` names the server through `OMZ_URL=<url>`, `OMZ_FINGERPRINT=<fingerprint>` and `OMZ_API_KEY=<api_key>`
(no profile file), or through `OMZ_CONFIG=<server_config>` for the commands that act on the server on this machine
(`status`, `pair`, `--local …`). Those three need the server on the same machine, its data directory readable
and `systemctl` on `PATH` (`omegastar-zero.service` is not a unit there, so `service:  inactive`).

The representative calls create, change and delete nothing: `status`, `pair`, `--local modules list`,
`--local api GET /api/modules`, `modules list` (human and `--json`), `modules get hello`, `modules get nope` (404),
`api GET /api/modules` (human and `--json`), `api` on a missing route and a missing person (404),
`people list` (human and `--json`), `x parity-sample list --json`, `hello greetings_list`, `people get` and
`x parity-sample get` on a nonexistent id (404), a missing path parameter, a missing required query parameter
(`tasks search`), a missing body (`people create`), an unknown option, an extra word, `--data` on a GET,
an unknown verb and an unknown module, `setup status`, `account show`, `server domain show`, `server hostnames list`,
`server update settings`, `admin reset-password` for an unknown email, a wrong API key, no API key, a wrong pinned
fingerprint and no pin.

## Normalization

Applied to stdout and stderr (and to `args`/`env` values that held them), in this order:

1. `<scratch>/config` → `<config>`, `<scratch>/home` → `<home>` (the case's own scratch paths).
2. `needs: server` only: the API key → `<api_key>`; the server's `server.toml` path → `<server_config>`; its
   `data_dir` → `<server_data>`; the base URL → `<url>`; the fingerprint (lowercase hex, and as `AB:CD:…` upper or
   lower case) → `<fingerprint>`.
3. `live-call--` only (facts about the server's environment in real answers): the database name (also the role
   name) as a whole word → `<database>`; `PostgreSQL <digits and dots>` → `PostgreSQL <pg_version>`; every IPv4
   address except `127.*`, `0.*` and the documentation ranges `192.0.2.*`, `198.51.100.*`, `203.0.113.*` → `<ip>`.
4. UUIDs (`8-4-4-4-12` hex) → `<uuid>`.
5. RFC 3339 timestamps (`YYYY-MM-DD[T ]HH:MM:SS[.fraction][Z|±HH[:]MM]`) → `<timestamp>`.
6. The CLI version `0.2.5`, not preceded or followed by a digit or a dot → `<version>`.

Column widths in tables are computed by the CLI from the raw values, so padding next to `<uuid>` and `<timestamp>`
keeps the raw width (36 and, for chrono's microsecond timestamps, 27 characters).

Error texts from the HTTP, TLS and TOML libraries (`error sending request for url (…): client error (Connect): tcp
connect error: Connection refused (os error 111)`, `builder error: relative URL without a base`, `invalid peer
certificate: UnknownIssuer`, TOML parse errors with their caret lines) are part of the golden as v0.2.5 prints them.

Two captures of every case gave identical normalized output.

## Skipped, and why

- `serve` with a valid or missing config: it starts the daemon (binds a port, writes its data directory). Only a
  malformed config is captured.
- `install` as root, `status --watch` / `install --watch` as root, `update-finish` with a real job: they change the
  machine (systemd units, `/etc`, `/var/lib`, releases). Only the unprivileged refusals and missing or malformed job
  files are captured.
- `self-update` without `--check` against a newer release, and against the default release source: it would
  download over the network and replace the binary. Captured with `OMZ_RELEASE_BASE`/`OMZ_RELEASE_API` pointing at
  local `file://` fixtures or an unreachable address.
- `login`, `setup pair`/`database`/`domain`/`sso`/`admin`, `account password`, `account passkeys add/rename/delete`,
  `admin reset-password`/`clear-passkeys` for a real account, `modules install/update/enable/disable/secret/remove`,
  `server domain set/remove/check`, `server certificate …`, `server google …`, `server hostnames set/remove`,
  `server update check/apply`, `server update settings set`, and every generated create/update/delete operation
  against the live server: they change server state. They are captured without a server (no profile, unreachable
  address) and with their argument checks only.
- `mcp` over stdio against the live server: see `../mcp-tools.json`. Here only `mcp` with empty stdin and
  `mcp config` are captured.
- `server runtime show`, `server update status`, `modules logs`: their answers change from run to run (pod states,
  release checks, log lines). Their help and their no-server errors are captured.
- Interactive prompts: stdin is never a terminal, so only the non-interactive refusal is captured
  (`args--login-no-password`: `Password needed: pass --password`). The certificate-trust prompt of `login` needs a
  reachable server with an untrusted certificate and would save a profile; it is not captured.
