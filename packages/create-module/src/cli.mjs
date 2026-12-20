import { KINDS, UsageError, nameProblem, parseArgs, scaffoldConfig, scaffoldPlugin, scaffoldServer } from "./scaffold.mjs";

export const HELP = `Usage: create-module <name> --kind server|plugin|config [options]

Kinds:
  server   A server module in TypeScript: server/src/modules/<name> with its ModuleSpec,
           routes, migration, OpenAPI document and tests, an app page in
           app/src/modules/<name>, and the one-line registrations.
           Run it from the root of an Omegastar Zero checkout.
  plugin   A frontend plugin: a Vite Module Federation remote in ./<name> that uses
           @omegastar-zero/sdk. Build it and upload it in Builder > Plugins.
  config   A config API: ./<name>.json, a spec you edit and create with omzero.

Options:
  --title <text>   Display name; made from <name> by default
  --repo <dir>     server: the checkout to add the module to (default: .)
  --block <n>      server: the migration block, such as 18000 (default: the next free one)
  --no-edit        server: print the shared one-line edits instead of making them
  --dry-run        server: show what would be made, write nothing
  --id <id>        plugin: plugin id, such as acme.board (default: local.<name>)
  --dir <dir>      plugin: where to write it (default: ./<name>)
  --sdk <spec>     plugin: where to get @omegastar-zero/sdk (default: the latest release)
  --out <file>     config: where to write the spec (default: ./<name>.json)
`;

function serverNext(name, result, log) {
  if (result.manual.length > 0) {
    log("\nMake these one-line edits yourself:");
    for (const edit of result.manual) log(`  ${edit.file} (${edit.where}):\n    ${edit.line.trim()}`);
  }
  log(`
Next:
  cd server
  bun run typecheck
  export OMZ_TEST_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres
  bun test src/modules/${name}
  bun run lint
Then run the gate in AGENTS.md, and replace the items in server/src/modules/${name} with the module's own records.`);
}

function pluginNext(result, log) {
  log(`
Next:
  cd ${result.dir}
  bun install
  bun run bundle
Then create its config API with omzero (see README.md) and upload the .tar.gz in Builder > Plugins as ${result.id}.`);
}

function configNext(name, result, log) {
  log(`
Next: edit the fields, then create the API:
  omzero api POST /api/v1/platform/apis/_validate --data '{"slug": "${name}", "spec": …}'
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
