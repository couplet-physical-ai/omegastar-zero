// Parity checker: diffs an OpenAPI document, an MCP server, an `omzero` CLI and migration files
// against the golden artifacts captured from v0.2.5. Run `bun tests/parity/check.ts --help`.

import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs as utilParseArgs } from "node:util";

import { ADDED_FILE, applyOpenApiAdded, loadOpenApiAdded } from "./lib/added.ts";
import { parseCliAdded, type CliAdded } from "./lib/clisurface.ts";
import { caseFixtures, commandArgv, loadCases, profileAccess, runCases, serverConfigFacts, type CliCase, type ServerAccess } from "./lib/cli.ts";
import { FIXTURES_FILE, loadFixtures, runFixtures, type FixtureRequest, type FixtureResult } from "./lib/fixtures.ts";
import { getJson, HttpError, type HttpOptions } from "./lib/http.ts";
import { parseJson, type Json } from "./lib/json.ts";
import { checkDocsBodies, parseDocsBodies } from "./lib/docsbodies.ts";
import { checkHttpEdges, type EdgeGolden } from "./lib/httpedges.ts";
import { listAdditions, renderListing } from "./lib/listadditions.ts";
import { checkMigrationRows, checkMigrations, goldenMigrations } from "./lib/migrations.ts";
import { addedTools, captureHttp, captureStdio, compareMcp, DEFAULT_PROTOCOL, goldenCapture, mcpEndpoint, mcpSection, type AddedTools, type McpCapture } from "./lib/mcp.ts";
import { checkHttp, checkStdio, loadGolden, scenarioFixtures, type FramesOptions, type LoadedGolden } from "./lib/mcpframes.ts";
import { RULES } from "./lib/normalize.ts";
import { BUILTIN_MODULES, diffOpenApi } from "./lib/openapi.ts";
import { newSection, passed, renderJson, renderText, type Section } from "./lib/report.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN_VERSION = "0.2.5";

export const USAGE = `Parity checker: diffs a server, its MCP endpoint, its CLI and its migrations against the golden
files captured from v${GOLDEN_VERSION} (tests/parity/golden/). Every difference is a bug unless README.md lists it.

Each finding has a class:
  BEHAVIOUR  What programs, agents and data depend on: exit codes, CLI stdout on success, the version,
             the CLI help surface (subcommands, options, positional arguments), HTTP status and error
             codes and error-body field names, the OpenAPI document and the MCP initialize/tools/list
             answers (prose included: summaries, descriptions, titles, examples, tool descriptions and
             instructions are ours and binding), migrations. An error fails the run (exit 1).
  WORDING    Text the CLI prints for people, which may follow the argument-parsing library the port
             uses: error messages, hint lines, messages inside JSON error bodies, the help text's
             layout and phrasing, stderr of a successful command. Listed under "WORDING (release
             notes)" and counted apart; it never fails unless --strict-wording.

Usage:
  bun tests/parity/check.ts [checks…] [options…]
  Values go as --name value or --name=value; one that starts with "-" needs the = form (--token=-abc).
  Flags take no value (--json, not --json=1). Positional arguments are an error.

Checks (combine freely; each prints its own section):
  --openapi <file|url>        Diff an OpenAPI 3.x document (a file, "-" for stdin, or a URL; a bare
                              server URL gets /api/openapi.json) against golden/openapi.json.
    --against <name|file>     Golden document: default (openapi.json; openapi-static.json when that
                              does not exist yet), static (openapi-static.json), config-api
                              (openapi-config-api.json), all-static (openapi-all-static.json),
                              module (openapi-<module>.json, a module's own spec().openapi), or a path.
    --module <id>             Compare only one module's slice on both sides (see Modules below).
                              The 0.3.0 additions named in golden/added-0.3.0.json ("openapi") are
                              checked in their place and removed before the compare (not for config-api).
  --mcp <url|command>         MCP initialize + tools/list. An http(s) URL is the server base or its /mcp
                              endpoint (streamable HTTP, JSON mode, Authorization from --token); anything
                              else is a command line spawned with the stdio transport, e.g.
                              --mcp "OMZ_URL=https://127.0.0.1:8443 omzero mcp". Repeatable. A command gets
                              OMZ_URL, OMZ_API_KEY and OMZ_FINGERPRINT from --live, --token and --fingerprint
                              when those are given (its own NAME=value words win). The command line is split
                              like a shell would, without expansion ($NAME stays literal); |, &&, ;, >, unquoted
                              globs and # comments are refused. The MCP SDK client is used: after the handshake
                              it also opens GET /mcp (a 405 answer is fine), and an answer whose JSON-RPC envelope
                              it rejects (an unknown top-level member, a malformed result._meta) shows as a
                              timeout with the SDK's reason; --mcp-frames compares the raw frames.
    --mcp-golden <key>        Section of golden/mcp-tools.json to compare with: http, stdio, http_member
                              (default: http for URLs, stdio for commands).
    --protocol-version <v>    protocolVersion sent in initialize (default: the golden one, else ${DEFAULT_PROTOCOL}).
  --mcp-frames <url|command>  Replay the JSON-RPC frames of golden/mcp-frames/ (format in its README.md) and
                              compare every answer (see How things compare). An http(s) URL (the server base
                              or its /mcp) replays the HTTP scenarios, one request per frame, with the
                              API key from --token and TLS from --fingerprint/--insecure. Anything else is a
                              command line ("omzero mcp", "bun server/src/main.ts mcp") started once per
                              stdio scenario with the golden stdin bytes, in a scratch HOME, with exactly
                              HOME, PATH=/usr/bin:/bin, XDG_CONFIG_HOME and the scenario's OMZ_URL,
                              OMZ_API_KEY and OMZ_FINGERPRINT, filled from --live (or the --server-profile
                              URL), --token and --fingerprint; the no-key, unknown-key, wrong-pin, no-pin
                              and unreachable variants are built from them (OMZ_* words of the command
                              itself are ignored there). Scenarios that need a server are skipped without
                              one. Repeatable. Added by themselves: --live and an http(s) --mcp target
                              replay the HTTP frames against their /mcp, and an --mcp command the stdio
                              frames when a live server is known (--live or --server-profile).
    --mcp-scenarios <regex>   Only the frame scenarios whose id matches (stdio--script, http--auth, …).
    --no-mcp-frames           Do not add the frame replays to --live and --mcp.
  --cli <omzero>              Replay golden/cli/index.json (format: golden/cli/README.md) against a binary
                              or a command line ("bun server/src/main.ts"; leading NAME=value words are
                              passed on): exit code, stdout and stderr after normalization, as BEHAVIOUR
                              or WORDING (see How things compare). Options, commands and stdout rows added
                              since v0.2.5 and named in golden/added-0.3.0.json (key "cli") are info notes,
                              not differences; anything else added still is one.
                              Each case runs
                              in a fresh scratch directory, cwd <home>, stdin /dev/null, with exactly
                              HOME=<home> PATH=/usr/bin:/bin XDG_CONFIG_HOME=<config> COLUMNS=100 NO_COLOR=1
                              TERM=dumb plus the case's env (the command itself is resolved on your PATH).
                              Cases with needs:"server" run only when a live server is known: they name it
                              with OMZ_URL=<url>, OMZ_FINGERPRINT=<fingerprint>, OMZ_API_KEY=<api_key>.
                              <uuid> in arguments becomes an id that names nothing
                              (01900000-0000-7000-8000-000000000000).
                              Cases and frame scenarios that name <fixture:NAME> first need the data of
                              golden/cli/fixtures.json. The checker makes it once per run on the live server,
                              as its admin, and fills each captured value in. Outputs turn the value back into
                              <fixture:NAME>. A fixture that fails makes its cases fail (could not run).
    --server-profile <dir>    An XDG_CONFIG_HOME whose current profile ($OMZ_PROFILE picks another) is the
                              live server: its url, fingerprint and api_key fill <url>, <fingerprint> and
                              <api_key>, and are the defaults of --token/--fingerprint for the HTTP and
                              stdio checks. --live, --token and --fingerprint win.
    --server-config <path>    The live server's server.toml, when that server runs on this machine: fills
                              <server_config> (OMZ_CONFIG for status, pair, --local …) and gives data_dir and
                              the database name for normalization. Cases needing it are skipped without it.
    --cases <regex>           Only the cases whose id matches.
    --keep-scratch            Keep the scratch directories (their path is printed).
    --strict-wording          WORDING differences fail too (errors, exit 1): the CLI's stdout and stderr
                              must then match the golden byte for byte after normalization, as before
                              the BEHAVIOUR/WORDING split.
    --strict-text             Alias of --strict-wording.
  --migrations <dir>          Every *.sql under <dir>, recursively
                              (node_modules, target, .git, dist and fixtures directories skipped):
                              file names, versions, descriptions (as sqlx derives them), no_tx, bytes and
                              SHA-384 against golden/migrations.json. Migrations v0.3.0 adds are listed in
                              golden/migrations-added.json. Their files may be absent. A present file or
                              applied row must match its entry, and any other extra file is an error.
  --migrations-db <pg url>    Rows of omz._sqlx_migrations (postgres.js, connect_timeout 10; a password missing
                              from the URL comes from PGPASSWORD or ~/.pgpass / PGPASSFILE): every golden
                              migration applied with the same description and checksum, success = true and
                              execution_time >= 0. A connection failure means the check could not run.
  --live <base url>           Runs --openapi <base>/api/openapi.json, --mcp <base>/mcp and --mcp-frames
                              <base>/mcp, and with --cli also the needs:"server" CLI cases against <base>.
                              Last, it runs --docs-bodies <base>.
  --docs-bodies <base url>    Replays golden/docs-bodies.json against a live server: each malformed or
                              mistyped JSON body to each docs route that reads one. Status and error code
                              are compared. It first makes a space, a page and a comment, and some valid
                              bodies change them, so it runs after every other check.
    --no-docs-bodies          Do not add the docs body replay to --live.
  --http-edges <base url>     Replays golden/http-edges.json against a live server: JSON, multipart, /mcp Accept
                              and web app cases recorded from v0.2.5. Status, error code and the recorded headers
                              are compared. --live runs it last. golden/notify-apns.json follows: the Apple push
                              key cases, whose keys are made at run time. Their success bodies are compared too.
    --web-dir <dir>           The server's web directory (OMZ_WEB_DIR). The web cases write their files there
                              first; without it they are skipped.
    --no-http-edges           Do not add the edge replay to --live.

Authentication and TLS (live calls):
  --token <token>             API key (omz_k_…) or session (omz_s_…), sent as "Authorization: Bearer <token>";
                              a value starting with "Bearer " or "Setup " is sent as given. Default: $OMZ_API_KEY.
  --insecure                  Accept a self-signed certificate.
  --fingerprint <sha256>      Pin the server's leaf certificate (hex, colons allowed); implies --insecure for
                              the CA check. Default: $OMZ_FINGERPRINT.
  --timeout <seconds>         Per request / per CLI case (default 30); four times that per stdio frame scenario.

Listing the additions (exclusive with every check above):
  --list-additions            Print one JSON document that lists every named addition of this release on top of
                              v${GOLDEN_VERSION}, for a release script to diff against its rules. It reads
                              golden/added-0.3.0.json (openapi, mcp_tools, mcp_frames and cli) and
                              golden/migrations-added.json. It also parses the SQL of each added migration for the
                              tables, columns and indexes it makes. Lists are sorted and the document has no
                              timestamps. Prose members (about, reason, ref) are left out. An added migration
                              without a file goes under missing_files. A statement the SQL parser does not model
                              goes under unparsed_statements. Either one makes the exit code 1.
    --migrations <dir>        Where the migration files are, searched by file name (default: server/src of this
                              repository).
    --out <file>              Write the document to <file> instead of stdout.

Output and other options:
  --golden <dir>              Golden directory (default: the golden/ next to this script).
  --actual-version <v>        Extra version string normalized to <version> (repeatable); the CLI's own
                              --version is detected, ${GOLDEN_VERSION} is always included.
  --json                      Print a machine-readable report instead of text.
  --errors-only               Hide warnings in the text report, WORDING included (unless --strict-wording).
  --verbose                   Also print the physical pointers behind each $ref.
  -h, --help                  This text.

Exit codes: 0 no BEHAVIOUR error (warnings and WORDING allowed), 1 a mismatch or a check that could not run
(unreachable server, missing binary), 2 usage error (bad flags, missing golden file, unreadable input).

Modules (--module <id>):
  An operation belongs to a module by the prefix of its operationId ("<prefix>.<verb>", the utoipa
  operation_id in v0.2.5); an operation without an operationId by its path.
    access     (crate omz-identity)  access.*, auth.*, keys.*, me.*  /api/auth/*, /api/me*, /api/keys*, /api/v1/access/*
    passwords  (crate omz-vault)     passwords.*                     /api/v1/passwords/*
    setup      (crate omz-setup)     setup.*, server.*               /api/setup/*, /api/v1/server/*
    platform                         platform.*, config APIs x.<slug>.*   /api/v1/platform/*, /api/v1/x/<slug>*
    services                         services.*, every service module's <id>.*   /api/v1/services/*, /api/v1/<id>/*
    chat                             chat.*                          /api/v1/chat-*
    every other module <id>          <id>.*                          /api/v1/<id>/*
  Also selected: any operation whose operationId starts with "<id>." — so --module hello is one service
  module and --module x.parity-sample one config API. Crate names work too (identity, vault, omz-people).
  Built-in module ids: ${BUILTIN_MODULES.join(", ")}.
  In the served document, component schemas merge first-wins in module order (utoipa OpenApi::merge), so
  a module whose schema shares a name with an earlier module's sees the earlier one there; compare a
  module's own fragment with --against module, the served document with the default golden.

How things compare:
  OpenAPI   paths and methods; per operation operationId, tags, summary, description, deprecated,
            security, x-omz-* and any other field exactly; parameters by (in, name) with required (path
            parameters default to true), schema, style/explode, and their order (path parameters are the
            CLI's positional arguments); requestBody (required, content types, schemas); responses (status
            codes, content types, schemas, headers). Schemas compare structurally: each side resolves
            $refs in its own components (cycle-safe), so another component name or inline-vs-$ref is fine,
            but any type, property, required, enum, format, nullable, items, oneOf/anyOf/allOf (order-only
            differences are warnings), additionalProperties, default, constraint, description, title or
            example difference is an error. Component names, which may legitimately differ, and unused
            components are warnings; info.version is ignored.
            A difference inside a shared component is reported once, under "components", with the
            operations that reach it. Paths (key order) and tags (list order) keep v0.2.5's order.
            Named additions (golden/added-0.3.0.json "openapi"): each must be there, exactly as named
            (a path with its operations, a schema, a tag, a property with its required place, an
            optional parameter, a response code), in the place the code puts it (map keys in key
            order; tags, parameters and required entries right after the named neighbour), and must
            not be something v0.2.5 has; an added property may not be required in a schema a v0.2.5
            request uses. They are then removed and the rest must equal the golden.
  MCP       initialize (protocolVersion, capabilities, serverInfo with the version normalized,
            instructions) and tools/list (names, order, description, inputSchema structurally with
            its descriptions, annotations exactly; all errors). The only differences accepted are the
            named additions of golden/added-0.3.0.json#mcp_tools: each added tool by name, right after
            the tool its "after" names, and each added input property of a v0.2.5 tool at its pointer.
  MCP frames  per frame, replies paired with the golden ones by their id: BEHAVIOUR is whether there
            is a reply, the id echoed back (exact JSON text: 0, "s13", 15.5, 1, 9007199254740993),
            result or error, the result exactly (numbers as their JSON text, object keys in any
            order; JSON inside a text content compared as JSON, its formatting a warning), the error
            code and any other member; error.message, error.data when it is only text (else its
            text leaves) and the texts of a tool error result (isError) are WORDING, except the
            "<status> <code>:" a tool error text starts with. stdio: also the exit code and whether stderr is empty (BEHAVIOUR),
            the stderr text (WORDING), and a reply line without newline (BEHAVIOUR). HTTP: also
            the status, the Content-Type media type, the kind of body (JSON-RPC, a batch array,
            other JSON, text, empty) and an Mcp-Session-Id header (BEHAVIOUR); a JSON error body
            compares like an error (code BEHAVIOUR, message and hint WORDING), a text body is
            WORDING. Order of replies differing from the golden is a warning.
  CLI       after normalization, by the kind of case:
            any case    the exit code (BEHAVIOUR).
            success     golden exit 0, not a help or version case: stdout byte for byte (BEHAVIOUR),
                        stderr (WORDING).
            version     version-- cases: stdout byte for byte (BEHAVIOUR).
            help        help--, help-short--, help-cmd--, help-sub--, live-module--, live-op--, live--
                        and any case with --help/-h or starting with help: the surface is BEHAVIOUR:
                        every subcommand (or command phrase) the golden lists must appear as a whole
                        word, every option of the golden's option lines and every positional of its
                        Arguments/usage (any case, <name> or [name]) must appear; an option the golden
                        never mentions is an error, except --help/-h/--version/-V (a warning); a
                        subcommand only the actual's commands list shows is a warning; a row only the
                        actual's generated listing (live-module--) shows is an error. The text
                        itself, read with any library's layout, is WORDING (shown as a unified diff).
            named       golden/added-0.3.0.json "cli": a named option, listing row (right after its
                        "after" row) or success-stdout row (right after the record whose id is its
                        "after", every v0.2.5 byte unchanged) is an info note; the lines of accepted
                        additions are left out of the help WORDING diff. A named response property
                        ("properties") goes into the golden JSON stdout with its pinned value, then
                        the stdout compares byte for byte.
            error       golden exit != 0: the status and code of "error: <status> <code>: …" lines and
                        the code and field names of JSON error bodies ({"error":{"code",…}} or
                        {"code","message","hint","fields"}) are BEHAVIOUR; messages, hints and the rest
                        of stdout and stderr (also output where the golden printed none) are WORDING.
            --strict-wording makes every WORDING difference an error.

Normalization:
  OpenAPI, MCP (golden/NORMALIZE.md): only a string exactly equal to the server's version becomes
            <version> (info.version is ignored anyway); any other volatile value is a difference.
  MCP frames (golden/mcp-frames/README.md): in every string, the API key → <api_key>, the server's
            base URL → <url>, its fingerprint (hex, AB:CD:…) → <fingerprint>, a fixture's captured
            value → <fixture:NAME> (scenarios that use fixtures), UUIDs → <uuid>, RFC 3339
            timestamps → <timestamp>; a whole string equal to 0.2.5 or the server's own
            serverInfo.version → <version>. A golden result "<tools/list>" stands for the tools of
            golden/mcp-tools.json in served order.
  CLI (golden/cli/README.md), applied to golden and actual output alike, in this order:
${RULES.map((r) => `    ${r.name.padEnd(10)} ${r.description}`).join("\n")}

Examples:
  bun tests/parity/check.ts --openapi http://127.0.0.1:8080/api/openapi.json --module people
  bun tests/parity/check.ts --openapi dump.json --against static
  bun tests/parity/check.ts --openapi people.json --against module --module people
  bun tests/parity/check.ts --mcp https://127.0.0.1:8443 --token "$OMZ_API_KEY" --insecure
  OMZ_PROFILE=admin bun tests/parity/check.ts --mcp "./omzero mcp" --server-profile ~/live/config
  bun tests/parity/check.ts --cli ./server/dist/omzero                       # offline cases only
  bun tests/parity/check.ts --cli ./omzero --cases '^help' --strict-wording   # help text byte for byte
  bun tests/parity/check.ts --cli ./omzero --server-profile ~/live/config --server-config ~/live/server.toml
  bun tests/parity/check.ts --migrations server/src --migrations-db postgres://omz@127.0.0.1/omz_check
  bun tests/parity/check.ts --live https://127.0.0.1:8443 --fingerprint ab:cd:… --cli ./omzero --json > report.json
  bun tests/parity/check.ts --list-additions --out additions.json
  bun tests/parity/check.ts --mcp-frames "bun server/src/main.ts mcp" --live https://127.0.0.1:8443 --fingerprint ab:cd:… --token "$OMZ_API_KEY"
  OMZ_PROFILE=admin bun tests/parity/check.ts --mcp-frames https://127.0.0.1:8443 --server-profile ~/live/config --mcp-scenarios http--
`;

export class UsageError extends Error {}

export interface Args {
  openapi?: string;
  against: string;
  module?: string;
  strictWording: boolean;
  mcp: string[];
  mcpFrames: string[];
  mcpScenarios?: RegExp;
  noMcpFrames: boolean;
  docsBodies?: string;
  noDocsBodies: boolean;
  httpEdges?: string;
  noHttpEdges: boolean;
  webDir?: string;
  mcpGolden?: string;
  protocolVersion?: string;
  cli?: string;
  serverProfile?: string;
  serverConfig?: string;
  cases?: RegExp;
  keepScratch: boolean;
  migrations?: string;
  migrationsDb?: string;
  live?: string;
  token?: string;
  insecure: boolean;
  fingerprint?: string;
  timeout: number;
  golden: string;
  versions: string[];
  json: boolean;
  errorsOnly: boolean;
  verbose: boolean;
  help: boolean;
  listAdditions: boolean;
  out?: string;
}

/** The option table for node:util parseArgs; every value option takes `--x v` or `--x=v`. */
const OPTIONS = {
  help: { type: "boolean", short: "h" },
  openapi: { type: "string" },
  against: { type: "string", default: "default" },
  module: { type: "string" },
  "strict-wording": { type: "boolean" },
  "strict-text": { type: "boolean" },
  mcp: { type: "string", multiple: true, default: [] as string[] },
  "mcp-frames": { type: "string", multiple: true, default: [] as string[] },
  "mcp-scenarios": { type: "string" },
  "no-mcp-frames": { type: "boolean", default: false },
  "docs-bodies": { type: "string" },
  "no-docs-bodies": { type: "boolean", default: false },
  "http-edges": { type: "string" },
  "no-http-edges": { type: "boolean", default: false },
  "web-dir": { type: "string" },
  "mcp-golden": { type: "string" },
  "protocol-version": { type: "string" },
  cli: { type: "string" },
  "server-profile": { type: "string" },
  "server-config": { type: "string" },
  cases: { type: "string" },
  "keep-scratch": { type: "boolean", default: false },
  migrations: { type: "string" },
  "migrations-db": { type: "string" },
  live: { type: "string" },
  token: { type: "string" },
  insecure: { type: "boolean", default: false },
  fingerprint: { type: "string" },
  timeout: { type: "string", default: "30" },
  golden: { type: "string" },
  "actual-version": { type: "string", multiple: true, default: [] as string[] },
  json: { type: "boolean", default: false },
  "errors-only": { type: "boolean", default: false },
  verbose: { type: "boolean", default: false },
  "list-additions": { type: "boolean", default: false },
  out: { type: "string" },
} as const;

function regex(flag: string, source: string | undefined): RegExp | undefined {
  if (source === undefined) return undefined;
  try {
    return new RegExp(source);
  } catch (error) {
    throw new UsageError(`${flag}: ${(error as Error).message}`);
  }
}

/** node:util parseArgs; its errors (unknown option, missing value, a positional) are usage errors. */
function parsed(argv: string[]) {
  try {
    return utilParseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false }).values;
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

export function parseArgs(argv: string[], env: Record<string, string | undefined> = process.env): Args {
  const v = parsed(argv);
  const timeout = Number(v.timeout);
  if (!Number.isFinite(timeout) || timeout <= 0) throw new UsageError(`--timeout: not a positive number: ${v.timeout}`);
  const args: Args = {
    openapi: v.openapi,
    module: v.module,
    mcpScenarios: regex("--mcp-scenarios", v["mcp-scenarios"]),
    mcpGolden: v["mcp-golden"],
    protocolVersion: v["protocol-version"],
    cli: v.cli,
    serverProfile: v["server-profile"],
    serverConfig: v["server-config"],
    cases: regex("--cases", v.cases),
    migrations: v.migrations,
    migrationsDb: v["migrations-db"],
    live: v.live,
    token: v.token,
    fingerprint: v.fingerprint,
    against: v.against,
    strictWording: v["strict-wording"] === true || v["strict-text"] === true,
    mcp: v.mcp,
    mcpFrames: v["mcp-frames"],
    noMcpFrames: v["no-mcp-frames"],
    docsBodies: v["docs-bodies"],
    noDocsBodies: v["no-docs-bodies"],
    httpEdges: v["http-edges"],
    noHttpEdges: v["no-http-edges"],
    webDir: v["web-dir"],
    keepScratch: v["keep-scratch"],
    insecure: v.insecure,
    timeout,
    golden: v.golden !== undefined ? resolve(v.golden) : join(HERE, "golden"),
    versions: v["actual-version"],
    json: v.json,
    errorsOnly: v["errors-only"],
    verbose: v.verbose,
    help: v.help === true,
    listAdditions: v["list-additions"],
    out: v.out,
  };
  if (args.token === undefined && env.OMZ_API_KEY) args.token = env.OMZ_API_KEY;
  if (args.fingerprint === undefined && env.OMZ_FINGERPRINT) args.fingerprint = env.OMZ_FINGERPRINT;
  if (args.live !== undefined && !/^https?:\/\//.test(args.live)) throw new UsageError(`--live needs an http(s) URL, got ${args.live}`);
  if (args.module !== undefined && args.openapi === undefined && args.live === undefined) throw new UsageError("--module applies to --openapi or --live");
  if (args.against === "module" && args.module === undefined) throw new UsageError("--against module needs --module <id>");
  if (args.serverConfig !== undefined && args.cli === undefined) throw new UsageError("--server-config applies to --cli");
  if (args.out !== undefined && !args.listAdditions) throw new UsageError("--out applies to --list-additions");
  if (args.listAdditions) {
    const checks = listConflicts(args);
    if (checks.length > 0) throw new UsageError(`--list-additions does not combine with ${checks.join(", ")}`);
    return args;
  }
  if (
    !args.help &&
    args.openapi === undefined &&
    args.mcp.length === 0 &&
    args.mcpFrames.length === 0 &&
    args.cli === undefined &&
    args.migrations === undefined &&
    args.migrationsDb === undefined &&
    args.live === undefined
  ) {
    throw new UsageError("nothing to check: give --openapi, --mcp, --mcp-frames, --cli, --migrations, --migrations-db or --live");
  }
  return args;
}

/** The check modes given next to --list-additions, which lists and checks nothing. */
function listConflicts(args: Args): string[] {
  const given: [string, boolean][] = [
    ["--openapi", args.openapi !== undefined],
    ["--mcp", args.mcp.length > 0],
    ["--mcp-frames", args.mcpFrames.length > 0],
    ["--cli", args.cli !== undefined],
    ["--migrations-db", args.migrationsDb !== undefined],
    ["--live", args.live !== undefined],
    ["--docs-bodies", args.docsBodies !== undefined],
    ["--http-edges", args.httpEdges !== undefined],
  ];
  return given.filter(([, on]) => on).map(([flag]) => flag);
}

/** --list-additions: the document to stdout or --out. Exit 1 when a migration file is missing or not understood. */
function listMode(args: Args): number {
  const dir = resolve(args.migrations ?? join(HERE, "..", "..", "server", "src"));
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new UsageError(`--migrations: no such directory ${dir}`);
  let listing: ReturnType<typeof listAdditions>;
  try {
    listing = listAdditions({ golden: args.golden, migrations: dir });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const text = renderListing(listing.doc);
  if (args.out !== undefined) writeFileSync(resolve(args.out), text);
  else process.stdout.write(text);
  if (!listing.ok) process.stderr.write("error: added migrations are missing or hold statements the list cannot read (missing_files, unparsed_statements)\n");
  return listing.ok ? 0 : 1;
}

function goldenFile(args: Args, name: string): string {
  const path = join(args.golden, name);
  if (!existsSync(path)) throw new UsageError(`golden file ${path} does not exist (yet)`);
  return path;
}

function readGolden(args: Args, name: string): Json {
  const path = goldenFile(args, name);
  return parseJson(readFileSync(path, "utf8"), path);
}

function openapiGoldenName(args: Args, notes: string[]): string {
  switch (args.against) {
    case "default":
      if (existsSync(join(args.golden, "openapi.json"))) return "openapi.json";
      if (existsSync(join(args.golden, "openapi-static.json"))) {
        notes.push("golden/openapi.json does not exist yet; compared with openapi-static.json");
        return "openapi-static.json";
      }
      return "openapi.json";
    case "static":
      return "openapi-static.json";
    case "config-api":
      return "openapi-config-api.json";
    case "all-static":
      return "openapi-all-static.json";
    case "module":
      return `openapi-${args.module ?? ""}.json`;
    default:
      return args.against;
  }
}

function httpOptions(args: Args): HttpOptions {
  return {
    ...(args.token !== undefined ? { token: args.token } : {}),
    insecure: args.insecure,
    ...(args.fingerprint !== undefined ? { fingerprint: args.fingerprint } : {}),
    timeoutSeconds: args.timeout,
  };
}

async function loadDocument(source: string, args: Args): Promise<Json> {
  if (/^https?:\/\//.test(source)) {
    const u = new URL(source);
    if (u.pathname === "" || u.pathname === "/") u.pathname = "/api/openapi.json";
    return (await getJson(u.toString(), httpOptions(args))) as Json;
  }
  if (source === "-") return parseJson(await new Response(Bun.stdin.stream()).text(), "stdin");
  if (!existsSync(source) || !statSync(source).isFile()) throw new UsageError(`--openapi: no such file ${source}`);
  return parseJson(readFileSync(source, "utf8"), source);
}

async function openapiCheck(args: Args, source: string): Promise<Section> {
  const notes: string[] = [];
  const goldenName = openapiGoldenName(args, notes);
  const named = ["default", "static", "config-api", "all-static", "module"].includes(args.against);
  const goldenPath = named ? join(args.golden, goldenName) : resolve(goldenName);
  if (!existsSync(goldenPath)) throw new UsageError(`golden file ${goldenPath} does not exist (yet)`);
  const golden = parseJson(readFileSync(goldenPath, "utf8"), goldenPath);
  let actual: Json;
  try {
    actual = await loadDocument(source, args);
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const s = newSection("openapi", `${source} vs ${goldenPath}`);
    s.failure = (error as Error).message;
    return s;
  }
  // 0.3.0's named additions (golden/added-0.3.0.json "openapi"): each checked in place, then removed.
  // A config API's own document has none.
  const added = goldenName === "openapi-config-api.json" ? undefined : loadOpenApiAdded(args.golden);
  const applied = added === undefined ? undefined : applyOpenApiAdded(golden, actual, added, args.module);
  const section = diffOpenApi(golden, applied?.doc ?? actual, {
    ...(args.module !== undefined ? { module: args.module } : {}),
    ...(added?.modules_added !== undefined ? { newModules: added.modules_added } : {}),
    actualLabel: source,
    goldenLabel: goldenPath,
  });
  if (applied !== undefined) {
    section.findings.unshift(...applied.findings);
    section.stats.additions = `${applied.named} named / ${applied.found} in place (golden/${ADDED_FILE})`;
    // Informational: whether the rest is the golden's JSON text exactly (info.version aside), key order included.
    const rest = structuredClone(applied.doc) as { info?: { version?: Json } };
    const goldenVersion = (golden as { info?: { version?: Json } }).info?.version;
    if (rest.info !== undefined && goldenVersion !== undefined) rest.info.version = goldenVersion;
    section.stats["v0.2.5 part"] = JSON.stringify(rest) === JSON.stringify(golden) ? "byte for byte the golden" : "compared structurally (key order or form differs)";
  }
  section.notes.unshift(...notes);
  return section;
}

/** The release's named additions to v0.2.5 (lib/added.ts), one key per surface (golden/README: "added-<release>.json"). */
export { ADDED_FILE };

/** The tools and tool input properties the release adds on purpose, when the golden directory names any. */
function addedMcpTools(args: Args): AddedTools | undefined {
  const path = join(args.golden, ADDED_FILE);
  if (!existsSync(path)) return undefined;
  try {
    return addedTools(parseJson(readFileSync(path, "utf8"), path), path);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

async function mcpCheck(args: Args, target: string): Promise<Section> {
  const http = /^https?:\/\//.test(target);
  const golden = readGolden(args, "mcp-tools.json");
  const key = args.mcpGolden ?? (http ? "http" : "stdio");
  const g = goldenCapture(golden, key);
  if (!g) throw new UsageError(`golden/mcp-tools.json has no "${key}" capture`);
  const section = mcpSection(`${target} vs golden/mcp-tools.json#${g.key}`);
  const protocol = args.protocolVersion ?? (typeof g.initialize.protocolVersion === "string" ? g.initialize.protocolVersion : DEFAULT_PROTOCOL);
  let actual: McpCapture;
  try {
    if (http) actual = await captureHttp(target, httpOptions(args), protocol);
    else {
      const env: Record<string, string> = {};
      if (args.live !== undefined) env.OMZ_URL = args.live;
      if (args.token !== undefined) env.OMZ_API_KEY = args.token.replace(/^Bearer /, "");
      if (args.fingerprint !== undefined) env.OMZ_FINGERPRINT = args.fingerprint;
      actual = await captureStdio(target, env, args.timeout, protocol);
    }
  } catch (error) {
    if (error instanceof HttpError || error instanceof Error) section.failure = error.message;
    return section;
  }
  const added = addedMcpTools(args);
  if (added !== undefined) section.notes.push(`named additions: golden/${ADDED_FILE}#mcp_tools`);
  compareMcp(g, actual, { versions: [GOLDEN_VERSION, ...args.versions], ...(added !== undefined ? { added } : {}) }, section);
  return section;
}

function serverAccess(args: Args): ServerAccess {
  let fromProfile: ServerAccess = {};
  if (args.serverProfile !== undefined) {
    try {
      fromProfile = profileAccess(resolve(args.serverProfile), process.env.OMZ_PROFILE || undefined);
    } catch (error) {
      throw new UsageError(`--server-profile: ${(error as Error).message}`);
    }
  }
  let facts: ServerAccess = {};
  if (args.serverConfig !== undefined) {
    const path = resolve(args.serverConfig);
    try {
      facts = { serverConfig: path, ...serverConfigFacts(path) };
    } catch (error) {
      throw new UsageError(`--server-config: ${(error as Error).message}`);
    }
  }
  const url = args.live ?? fromProfile.url;
  const fingerprint = args.fingerprint ?? fromProfile.fingerprint;
  const apiKey = args.token !== undefined ? args.token.replace(/^Bearer /, "") : fromProfile.apiKey;
  return {
    ...facts,
    ...(url !== undefined ? { url: url.replace(/\/+$/, "") } : {}),
    ...(fingerprint !== undefined ? { fingerprint } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

/** golden/cli/fixtures.json as made on each server, by URL and API key: one run per check.ts process. */
const fixtureRuns = new Map<string, Promise<FixtureResult>>();

/**
 * The data golden/cli/fixtures.json makes on the server, for the cases and frame scenarios that name a fixture.
 * The requests run once per process, the first time a check needs them.
 * They run as the admin of --live or --server-profile, with the API key and pin of the other live checks.
 * `base` names another server: the one an HTTP frames target reaches.
 * Undefined without a server URL or an API key: the cases that need fixtures are then skipped.
 */
export async function serverFixtures(args: Args, base?: string): Promise<FixtureResult | undefined> {
  const access = serverAccess(args);
  const url = (base ?? access.url)?.replace(/\/+$/, "");
  if (url === undefined || access.apiKey === undefined) return undefined;
  const file = join(args.golden, "cli", FIXTURES_FILE);
  let requests: FixtureRequest[] = [];
  try {
    if (existsSync(file)) requests = loadFixtures(file);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  // One run per server, however its URL is spelled (scheme and host case, a trailing slash).
  let canonical = url;
  try {
    canonical = new URL(url).href.replace(/\/+$/, "");
  } catch {
    // Not a URL: the requests fail and say why.
  }
  const key = `${canonical}\n${access.apiKey}`;
  let pending = fixtureRuns.get(key);
  if (pending === undefined) {
    const fingerprint = access.fingerprint ?? args.fingerprint;
    pending = runFixtures(requests, url, { token: access.apiKey, insecure: args.insecure, timeoutSeconds: args.timeout, ...(fingerprint !== undefined ? { fingerprint } : {}) });
    fixtureRuns.set(key, pending);
  }
  return pending;
}

/** Whether a selected case names a fixture. */
function casesNeedFixtures(cases: CliCase[], filter: RegExp | undefined): boolean {
  return cases.some((c) => (filter === undefined || filter.test(c.id)) && caseFixtures(c).size > 0);
}

async function cliCheck(args: Args): Promise<Section> {
  const dir = join(args.golden, "cli");
  if (!existsSync(join(dir, "index.json"))) throw new UsageError(`golden file ${join(dir, "index.json")} does not exist (yet)`);
  const cases = loadCases(dir);
  try {
    commandArgv(args.cli as string);
  } catch (error) {
    throw new UsageError(`--cli: ${(error as Error).message}`);
  }
  const addedPath = join(args.golden, "added-0.3.0.json");
  let added: CliAdded | undefined;
  try {
    const named = existsSync(addedPath) ? (parseJson(readFileSync(addedPath, "utf8"), addedPath) as Record<string, unknown>) : {};
    if (named.cli !== undefined) added = parseCliAdded(named.cli);
  } catch (error) {
    throw new UsageError(`${addedPath}: ${(error as Error).message}`);
  }
  const fixtures = casesNeedFixtures(cases, args.cases) ? await serverFixtures(args) : undefined;
  return runCases(cases, {
    command: args.cli as string,
    ...(added !== undefined ? { added } : {}),
    ...(fixtures !== undefined ? { fixtures } : {}),
    goldenDir: dir,
    server: serverAccess(args),
    timeoutSeconds: args.timeout,
    versions: [GOLDEN_VERSION, ...args.versions],
    ...(args.cases !== undefined ? { filter: args.cases } : {}),
    keepScratch: args.keepScratch,
    strictWording: args.strictWording,
  });
}

/** --server-profile supplies --token and --fingerprint for the HTTP checks when they are not given. */
export function applyProfile(args: Args): void {
  if (args.serverProfile === undefined) return;
  let access: ServerAccess;
  try {
    access = profileAccess(resolve(args.serverProfile), process.env.OMZ_PROFILE || undefined);
  } catch (error) {
    throw new UsageError(`--server-profile: ${(error as Error).message}`);
  }
  if (args.token === undefined && access.apiKey !== undefined) args.token = access.apiKey;
  if (args.fingerprint === undefined && access.fingerprint !== undefined) args.fingerprint = access.fingerprint;
}

const isUrl = (target: string) => /^https?:\/\//.test(target);

/**
 * Include each explicit --mcp-frames target.
 * When none is a URL, include <live>/mcp and each HTTP(S) --mcp target.
 * When --live or --server-profile identifies a server, include each --mcp command.
 */
export function frameTargets(args: Args): { target: string; auto: boolean }[] {
  const out = args.mcpFrames.map((target) => ({ target, auto: false }));
  if (args.noMcpFrames) return out;
  if (!out.some((t) => isUrl(t.target))) {
    const urls = [...(args.live !== undefined ? [`${args.live.replace(/\/+$/, "")}/mcp`] : []), ...args.mcp.filter(isUrl)];
    for (const target of urls) if (!out.some((t) => mcpEndpoint(t.target) === mcpEndpoint(target))) out.push({ target, auto: true });
  }
  if (serverAccess(args).url !== undefined) {
    for (const target of args.mcp) if (!isUrl(target) && !out.some((t) => t.target === target)) out.push({ target, auto: true });
  }
  return out;
}

async function framesCheck(args: Args, target: string, auto: boolean): Promise<Section> {
  const dir = join(args.golden, "mcp-frames");
  if (!existsSync(join(dir, "index.json"))) {
    if (!auto) throw new UsageError(`golden file ${join(dir, "index.json")} does not exist (yet)`);
    const section = mcpSection(`frames: ${target}`);
    section.notes.push(`${join(dir, "index.json")} does not exist; no frames replayed`);
    return section;
  }
  let loaded: LoadedGolden;
  try {
    loaded = loadGolden(dir);
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const options: FramesOptions = {
    timeoutSeconds: args.timeout,
    versions: [GOLDEN_VERSION, ...args.versions],
    ...(args.mcpScenarios !== undefined ? { filter: args.mcpScenarios } : {}),
    strictWording: args.strictWording,
    http: { insecure: args.insecure, timeoutSeconds: args.timeout, ...(args.fingerprint !== undefined ? { fingerprint: args.fingerprint } : {}) },
  };
  const access = serverAccess(args);
  const server = {
    ...(access.apiKey !== undefined ? { apiKey: access.apiKey } : {}),
    ...(access.fingerprint !== undefined ? { fingerprint: access.fingerprint } : {}),
  };
  // The fixtures live on the server the scenarios reach: the HTTP target's, or the one stdio's OMZ_URL names.
  const transport = isUrl(target) ? "http" : "stdio";
  const needed = loaded.golden.scenarios.some(
    (s) => s.transport === transport && (args.mcpScenarios === undefined || args.mcpScenarios.test(s.id)) && scenarioFixtures(s, loaded.inputs.get(s.id)).size > 0,
  );
  const fixtures = needed ? await serverFixtures(args, isUrl(target) ? mcpEndpoint(target).replace(/\/mcp\/?$/, "") : undefined) : undefined;
  if (fixtures !== undefined) options.fixtures = fixtures;
  if (isUrl(target)) return checkHttp(loaded, target, server, options);
  return checkStdio(loaded, target, { ...server, ...(access.url !== undefined ? { url: access.url } : {}) }, options);
}

/** A live run that does not read the server's applied migrations says so as a skip: it is not a full parity pass. */
export function migrationsNotRead(args: Pick<Args, "live" | "migrationsDb">): Section | undefined {
  if (args.live === undefined || args.migrationsDb !== undefined) return undefined;
  const section = newSection("migrations-db", "omz._sqlx_migrations of the live server");
  section.skipped.push({ id: "migrations-db", reason: "--live without --migrations-db: the server's applied migrations were not checked" });
  return section;
}

export async function run(args: Args): Promise<Section[]> {
  const sections: Section[] = [];
  const openapiSource = args.openapi ?? (args.live !== undefined ? `${args.live.replace(/\/+$/, "")}/api/openapi.json` : undefined);
  if (openapiSource !== undefined) sections.push(await openapiCheck(args, openapiSource));
  const mcpTargets = [...args.mcp];
  if (args.live !== undefined && !mcpTargets.some((t) => /^https?:\/\//.test(t))) mcpTargets.push(`${args.live.replace(/\/+$/, "")}/mcp`);
  for (const target of mcpTargets) sections.push(await mcpCheck(args, target));
  for (const { target, auto } of frameTargets(args)) sections.push(await framesCheck(args, target, auto));
  if (args.cli !== undefined) sections.push(await cliCheck(args));
  if (args.migrations !== undefined || args.migrationsDb !== undefined) {
    const path = goldenFile(args, "migrations.json");
    const golden = goldenMigrations(parseJson(readFileSync(path, "utf8"), path));
    const addedPath = join(args.golden, "migrations-added.json");
    const added = existsSync(addedPath) ? goldenMigrations(parseJson(readFileSync(addedPath, "utf8"), addedPath)) : [];
    if (args.migrations !== undefined) {
      if (!existsSync(args.migrations)) throw new UsageError(`--migrations: no such directory ${args.migrations}`);
      sections.push(checkMigrations(golden, args.migrations, path, added));
    }
    if (args.migrationsDb !== undefined) sections.push(await checkMigrationRows(golden, args.migrationsDb, path, args.timeout, added));
  }
  const unread = migrationsNotRead(args);
  if (unread !== undefined) sections.push(unread);
  // Last: the replay makes docs content, which no earlier check may see.
  const docsBase = args.docsBodies ?? (args.noDocsBodies ? undefined : args.live);
  if (docsBase !== undefined) {
    const path = goldenFile(args, "docs-bodies.json");
    sections.push(await checkDocsBodies(parseDocsBodies(readFileSync(path, "utf8")), docsBase, httpOptions(args), path));
  }
  const edgesBase = args.httpEdges ?? (args.noHttpEdges ? undefined : args.live);
  // The release-note edge cases, then the Apple push key cases (same format; their keys are made at run time).
  for (const name of ["http-edges.json", "notify-apns.json"]) {
    const path = join(args.golden, name);
    if (edgesBase === undefined || !existsSync(path)) continue;
    const golden = JSON.parse(readFileSync(path, "utf8")) as EdgeGolden;
    sections.push(await checkHttpEdges(golden, edgesBase, httpOptions(args), args.webDir, path));
  }
  return sections;
}

export async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`error: ${(error as Error).message}\n\nRun with --help for usage.\n`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.listAdditions) {
    try {
      return listMode(args);
    } catch (error) {
      if (!(error instanceof UsageError)) throw error;
      process.stderr.write(`error: ${error.message}\n`);
      return 2;
    }
  }
  let sections: Section[];
  try {
    applyProfile(args);
    sections = await run(args);
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`error: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
  if (args.json) process.stdout.write(`${renderJson(sections)}\n`);
  else {
    const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
    process.stdout.write(`${renderText(sections, { color, warnings: !args.errorsOnly, verbose: args.verbose })}\n`);
  }
  return passed(sections) ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
