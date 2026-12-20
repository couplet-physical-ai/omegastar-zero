import { KINDS, UsageError, nameProblem, parseArgs, scaffoldConfig, scaffoldPlugin, scaffoldServer, scaffoldService } from "./scaffold.mjs";

export const HELP = `Usage: create-module <name> --kind server|plugin|service|config [options]

Kinds:
  server   A server module in TypeScript: server/src/modules/<name> with its ModuleSpec,
           routes, migration, OpenAPI document and tests, an app page in
           app/src/modules/<name>, and the one-line registrations.
           Run it from the root of an Omegastar Zero checkout.
  plugin   A frontend plugin: a Vite Module Federation remote in ./<name> that uses
           @omegastar-zero/sdk. Build it and upload it in Builder > Plugins.
  service  A service module: ./<name>, a Bun and Hono program with its manifest,
           its own table, a UI plugin, tests and an image build, copied from
           examples/hello-service. Run it from the root of a checkout.
  config   A config API: ./<name>.json, a spec you edit and create with omzero.

Options:
  --title <text>   Display name; made from <name> by default
  --repo <dir>     server, service: the checkout (default: .)
  --block <n>      server: the migration block, 20000 to 29000 (default: the next free one)
  --no-edit        server: print the shared one-line edits instead of making them
  --dry-run        server: show what would be made, write nothing
  --id <id>        plugin: plugin id, such as acme.board (default: local.<name>)
  --dir <dir>      plugin, service: where to write it (default: ./<name>)
  --sdk <spec>     plugin: where to get @omegastar-zero/sdk (default: the latest release)
  --out <file>     config: where to write the spec (default: ./<name>.json)
`;

function serverNext(name, result, log) {
  if (result.planned) {
    log("\nwould make these one-line edits:");
    for (const edit of result.planned) log(`  ${edit.file} (${edit.where}):\n    ${edit.line.trim()}`);
    return;
  }
  if (result.manual.length > 0) {
    log("\nMake these one-line edits yourself:");
    for (const edit of result.manual) log(`  ${edit.file} (${edit.where}):\n    ${edit.line.trim()}`);
  }
  log(`
Next:
  (cd server && bun install --frozen-lockfile) && (cd app && bun install --frozen-lockfile)
  cd server
  bun run typecheck
  export OMZ_TEST_DATABASE_URL='postgres://<user>:<password>@127.0.0.1:5432/postgres'   # may create databases
  OMZ_GATE=1 bun run test ${name}                 # the runner; OMZ_GATE=1: fail, not skip, without the database
  bun run lint
  cd ../app
  bun run test src/modules/${name}                # Node.js 22+, or: bun --bun x vitest run src/modules/${name}
  bun run typecheck && bun run lint
Members need ${name}:read (and ${name}:write to change items): give them a role with it in Access.
Then run the gate in AGENTS.md, and replace the items in server/src/modules/${name} with the module's own records.`);
}

function pluginNext(result, log) {
  log(`
Next:
  cd ${result.dir}
  bun install
  bun run test
  bun run typecheck && bun run lint
  bun run bundle
Then create its config API and upload the .tar.gz as ${result.id} with omzero, as README.md shows.`);
}

function serviceNext(name, result, log) {
  log(`
Next:
  cd ${result.dir}
  bun install
  bun test
  bun run typecheck                                     # bun test and the build do not check types
  sudo NEEDRESTART_MODE=l apt-get install -y buildah    # once; NEEDRESTART_MODE=l keeps K3s running
  bun run image                                         # builds the page and the binary first
  rm -f ${name}.tar
  buildah push ${result.image} docker-archive:${name}.tar:${result.image}
  sudo k3s ctr --namespace k8s.io images import ${name}.tar
  omzero modules install omz-module.json
Then replace the greetings with the module's own records: src/app.ts, src/store.ts, src/openapi.ts, omz-module.json,
ui/omegastar-plugin.json, ui/src/Greetings.tsx, test/ and README.md. docs/build/service.md explains each piece.
A new version: bun run set-version <x.y.z>, then the image steps again and omzero modules update ${name} ./omz-module.json.`);
}

function configNext(name, result, log) {
  log(`
Next: edit the fields, then check and create the API:
  omzero api POST /api/v1/platform/apis/_validate --data @${result.path}
  omzero api POST /api/v1/platform/apis --data @${result.path}
Its records are then at /api/v1/x/${name}, as MCP tools x_${name.replaceAll("-", "_")}_* and as commands: omzero x ${name} list`);
}

/** Runs the scaffolder; returns the exit code. */
export function main(argv, log, warn) {
  try {
    const { words, flags } = parseArgs(argv);
    if (flags.help || words.length === 0) {
      log(HELP);
      return flags.help ? 0 : 2;
    }
    if (words.length > 1) throw new UsageError(`one name only, got ${words.join(" ")}`);
    const name = words[0];
    const kind = flags.kind;
    if (!KINDS.includes(kind)) throw new UsageError(`--kind is one of ${KINDS.join(", ")}`);
    const problem = nameProblem(kind, name);
    if (problem) throw new UsageError(problem);
    if (kind === "server") serverNext(name, scaffoldServer(name, flags, log), log);
    if (kind === "plugin") pluginNext(scaffoldPlugin(name, flags, log), log);
    if (kind === "service") serviceNext(name, scaffoldService(name, flags, log), log);
    if (kind === "config") configNext(name, scaffoldConfig(name, flags, log), log);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      warn(`create-module: ${error.message}`);
      return 2;
    }
    warn(`create-module: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
