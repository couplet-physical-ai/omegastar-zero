// Scaffolds a module of one of four kinds. Plain Node, no dependencies, so `npx` and `bunx` run it as is.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
export const KINDS = ["server", "plugin", "service", "config"];
/** Where a plugin takes @omegastar-zero/sdk from when no `--sdk` is given. */
export const SDK_RELEASE = "https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-sdk.tgz";

const FIRST_ADDED_BLOCK = 20000;
const LAST_ADDED_BLOCK = 29000;

export class UsageError extends Error {}

/** `--flag value`, `--flag=value` and bare words. */
export function parseArgs(argv) {
  const words = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const [name, inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (["help", "no-edit", "dry-run"].includes(name)) {
      flags[name] = true;
    } else if (inline !== undefined) {
      flags[name] = inline;
    } else if (i + 1 < argv.length) {
      flags[name] = argv[i + 1];
      i += 1;
    } else {
      throw new UsageError(`--${name} needs a value`);
    }
  }
  return { words, flags };
}

/** `tasks` → `Tasks`, `asset-tracker` → `Asset Tracker`. */
export function titleOf(name) {
  return name
    .split(/[-_.]/)
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

export const pascalOf = (name) => titleOf(name).replaceAll(" ", "");

/** Checks `name` for `kind` and returns why it is wrong, or null. */
export function nameProblem(kind, name) {
  if (!name) return "give a name";
  if (kind === "server" && !/^[a-z][a-z0-9]{1,29}$/.test(name)) {
    return "a server module id is 2-30 lowercase letters and digits, starting with a letter, such as inventory";
  }
  if (kind === "plugin" && !/^[a-z][a-z0-9-]{0,40}$/.test(name)) {
    return "a plugin name is lowercase letters, digits and dashes, such as board";
  }
  if (kind === "service" && !/^[a-z][a-z0-9]{1,29}$/.test(name)) {
    return "a service module id is 2-30 lowercase letters and digits, starting with a letter, such as notes";
  }
  if (kind === "config" && !/^[a-z][a-z0-9-]{0,29}$/.test(name)) {
    return "a config API slug is up to 30 lowercase letters, digits and dashes, such as assets";
  }
  return null;
}

/** `^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$`, the server's rule for plugin ids. */
export const isPluginId = (id) => /^[a-z0-9]+(\.[a-z0-9][a-z0-9-]{0,40}){1,3}$/.test(id);

/** Replaces every `__KEY__` in `text`, longest keys first. */
export function fill(text, values) {
  return Object.keys(values)
    .sort((a, b) => b.length - a.length)
    .reduce((out, key) => out.replaceAll(`__${key}__`, values[key]), text);
}

/** Every file under `dir`, as paths relative to it. */
function walk(dir, base = dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path, base) : [relative(base, path)];
  });
}

/** Copies a template directory into `target`: placeholders filled in names and contents, `.tmpl` dropped. */
export function copyTemplate(template, target, values, written = []) {
  for (const file of walk(template)) {
    let out = fill(file.replace(/\.tmpl$/, ""), values);
    if (out === "gitignore") out = ".gitignore";
    const path = join(target, out);
    if (existsSync(path)) throw new UsageError(`${path} exists already`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, fill(readFileSync(join(template, file), "utf8"), values));
    written.push(path);
  }
  return written;
}

/** The migration blocks of 1000 that the range table in AGENTS.md hands out to added modules, from 20000 on. */
export function tableBlocks(agents) {
  return [...agents.matchAll(/^\|\s*(\d+) to (\d+)\s*\|/gm)]
    .map((m) => [Number(m[1]), Number(m[2])])
    .filter(([start, end]) => start >= FIRST_ADDED_BLOCK && end - start === 999)
    .map(([start]) => start);
}

/** The blocks of 1000 that hold a migration of a server module: `server/src/modules/<id>/migrations/<version>_<name>.sql`. */
export function migrationBlocks(repo) {
  const modules = join(repo, "server", "src", "modules");
  if (!existsSync(modules)) return [];
  const blocks = new Set();
  for (const module of readdirSync(modules)) {
    const dir = join(modules, module, "migrations");
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    for (const file of readdirSync(dir)) {
      const version = /^(\d+)_.*\.sql$/.exec(file)?.[1];
      if (version !== undefined) blocks.add(Math.floor(Number(version) / 1000) * 1000);
    }
  }
  return [...blocks].sort((a, b) => a - b);
}

/** The first free migration block of 1000 for an added module: in neither the AGENTS.md table nor `taken`. */
export function nextBlock(agents, taken = []) {
  const used = new Set([...tableBlocks(agents), ...taken]);
  for (let block = FIRST_ADDED_BLOCK; block <= LAST_ADDED_BLOCK; block += 1000) {
    if (!used.has(block)) return block;
  }
  throw new UsageError("every migration block from 20000 to 29999 is taken");
}

/**
 * Inserts `line` after the last line matching `anchor`, or before the first matching `before`.
 * Returns the new text, the same text when `line` is already there, or null when no anchor matches.
 */
export function insertLine(text, line, { after, before } = {}) {
  const lines = text.split("\n");
  if (lines.some((l) => l.trim() === line.trim())) return text;
  let at = -1;
  if (before) at = lines.findIndex((l) => before.test(l));
  if (at < 0 && after) {
    const last = lines.findLastIndex((l) => after.test(l));
    if (last >= 0) at = last + 1;
  }
  if (at < 0) return null;
  lines.splice(at, 0, line);
  return lines.join("\n");
}

/** The one-line registrations a server module needs, each with its file and where it goes. */
export function serverEdits(id, name, block) {
  return [
    {
      file: "server/src/server/modules.ts",
      line: `import { spec as ${id}Spec } from "../modules/${id}/index.ts";`,
      after: /^import (\{ spec as \w+ \}|type \{ ModuleSpec \}) from "\.\.\//,
      where: "after the other module imports",
    },
    {
      file: "server/src/server/modules.ts",
      line: `    ${id}Spec(),`,
      after: /^\s+(\w+Spec\(\),|return \[)$/,
      where: "at the end of the list returned by all()",
    },
    {
      file: "app/src/modules/registry.ts",
      line: `  { id: "${id}", name: "${name}", path: "/${id}", page: lazy(() => import("./${id}")) },`,
      before: /^\s*\/\/ Added modules go above this line/,
      after: /^\s*\{ id: "[^"]+", .*\},$/,
      where: "in the modules list, above the line \"// Added modules go above this line\"",
    },
    {
      file: "AGENTS.md",
      line: `| ${block} to ${block + 999} | \`${id}\` |`,
      before: /^\|\s*\d+ to \d+\s*\|\s*Added modules/,
      after: /^\|\s*\d+ to \d+\s*\|/,
      where: "in the migration range table",
    },
  ];
}

function requireRepo(repo) {
  const marks = ["AGENTS.md", "server/src/core/index.ts", "server/src/server/modules.ts", "app/src/modules/registry.ts"];
  const missing = marks.filter((mark) => !existsSync(join(repo, mark)));
  if (missing.length > 0) {
    throw new UsageError(
      `${repo} is not an Omegastar Zero checkout (no ${missing.join(", ")}). Run this from the repository root or pass --repo.`,
    );
  }
}

/** A display name that fits in the generated TypeScript, JSON and JSX strings as it is. */
function checkTitle(title) {
  if (!/^[^"\\`$<>{}\p{Cc}]{1,80}$/u.test(title) || title.includes("*/")) {
    throw new UsageError("--title is 1 to 80 characters without quotes, backslashes, braces, angle brackets or line breaks");
  }
  return title;
}

/** The migration block to use: `--block`, or the next free one. A block that is taken already is refused. */
function chooseBlock(repo, flags) {
  const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
  const migrations = migrationBlocks(repo);
  if (!flags.block) return nextBlock(agents, migrations);
  const block = Number(flags.block);
  if (!Number.isInteger(block) || block < FIRST_ADDED_BLOCK || block > LAST_ADDED_BLOCK || block % 1000 !== 0) {
    throw new UsageError("--block is a multiple of 1000 from 20000 to 29000");
  }
  if (tableBlocks(agents).includes(block) || migrations.includes(block)) {
    throw new UsageError(`migration block ${block} is taken already; leave out --block to get the next free one`);
  }
  return block;
}

/** A server module: its directory under server/src/modules, its migration, the app page, and the shared one-line registrations. */
export function scaffoldServer(name, flags, log) {
  const repo = resolve(flags.repo ?? ".");
  requireRepo(repo);
  const module = join(repo, "server", "src", "modules", name);
  const page = join(repo, "app", "src", "modules", name);
  for (const path of [module, page]) {
    if (existsSync(path)) throw new UsageError(`${path} exists already`);
  }
  const block = chooseBlock(repo, flags);
  const title = checkTitle(flags.title ?? titleOf(name));
  const values = { ID: name, NAME: title, PASCAL: pascalOf(name), BLOCK: String(block), BLOCK_END: String(block + 999) };
  if (flags["dry-run"]) {
    log(`would create server/src/modules/${name} with migrations from ${block} and app/src/modules/${name}`);
    return { planned: serverEdits(name, title, block), manual: [], block };
  }
  const written = copyTemplate(join(TEMPLATES, "server", "module"), module, values);
  copyTemplate(join(TEMPLATES, "server", "app"), page, values, written);
  for (const path of written) log(`created ${relative(repo, path)}`);
  const manual = [];
  for (const edit of serverEdits(name, title, block)) {
    const path = join(repo, edit.file);
    const before = readFileSync(path, "utf8");
    const after = flags["no-edit"] ? null : insertLine(before, edit.line, edit);
    if (after === null) {
      manual.push(edit);
    } else if (after !== before) {
      writeFileSync(path, after);
      log(`edited  ${edit.file}: ${edit.line.trim()}`);
    }
  }
  return { manual, block };
}

/** A frontend plugin: a Vite Module Federation remote using the SDK. */
export function scaffoldPlugin(name, flags, log) {
  const dir = resolve(flags.dir ?? name);
  const id = flags.id ?? `local.${name}`;
  if (!isPluginId(id)) throw new UsageError(`--id ${id} is not a plugin id; use dot-separated parts, such as acme.${name}`);
  const values = {
    DIR: name,
    NAME: flags.title ?? titleOf(name),
    PLUGIN_ID: id,
    REMOTE: id.replace(/[.-]/g, "_"),
    SPACE: name,
    SLUG: `${name}-notes`.slice(0, 30).replace(/-+$/, ""),
    SDK: flags.sdk ?? SDK_RELEASE,
  };
  const written = copyTemplate(join(TEMPLATES, "plugin"), dir, values);
  for (const path of written) log(`created ${relative(process.cwd(), path)}`);
  return { dir, id };
}

/** The example a service module starts from, and the files of it that are not copied. */
export const SERVICE_EXAMPLE = join("examples", "hello-service");
const SERVICE_SKIP = new Set(["node_modules", "dist", "bun.lock"]);

/** Every file of the example to copy, as paths relative to it. */
function serviceFiles(dir, base = dir) {
  return readdirSync(dir).flatMap((entry) => {
    if (SERVICE_SKIP.has(entry) || entry.endsWith(".tar.gz") || entry.endsWith(".tar")) return [];
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? serviceFiles(path, base) : [relative(base, path)];
  });
}

/**
 * One file of the example, made the new module's.
 * `hello` becomes the id in every case.
 * Paths to `packages/` and `docs/` point from the new place to the checkout.
 * The frozen installs go, since the lockfiles named the example.
 * Vite runs on Bun, so the build needs no particular Node.js.
 */
export function serviceText(text, id, title, repoFromHere) {
  return text
    // Greetings in prose stay greetings; only the id "hello" becomes the module's id.
    .replaceAll("says hello", "sends a greeting")
    .replaceAll("Say hello", "Write a greeting")
    .replace(
      /"description": "Send a greeting to a colleague; they get a notification\. A service module example\."/,
      `"description": "TODO: say what ${title} does. It starts as a copy of the greetings example."`,
    )
    .replace(
      /"description": "A service module example: [^"]*"/,
      `"description": "${title}: a service module, started from the greetings example."`,
    )
    .replaceAll("sudo k3s ctr images import", "sudo k3s ctr --namespace k8s.io images import")
    .replaceAll("HELLO", id.toUpperCase())
    .replaceAll("Hello", title)
    .replaceAll("hello", id)
    .replace(/(?:\.\.\/)+(packages|docs)\//g, `${repoFromHere}/$1/`)
    .replaceAll("bun install --frozen-lockfile", "bun install")
    .replace(/(?<!--bun )\bvite build\b/g, "bun --bun vite build");
}

/** `bun run set-version <x.y.z>` for a service module: one command for the version's seven places. */
export const SET_VERSION = `// bun run set-version 0.2.0: writes the module's version where it is named, and the image tag with it.
// The places: package.json (version and the image script), omz-module.json (version and runtime.image),
// ui/package.json, ui/omegastar-plugin.json, the OpenAPI document in src/openapi.ts, and the image tag in README.md.
const FILES = ["package.json", "omz-module.json", "ui/package.json", "ui/omegastar-plugin.json", "src/openapi.ts", "README.md"];

const next = process.argv[2] ?? "";
if (!/^\\d+\\.\\d+\\.\\d+(-[0-9A-Za-z.-]+)?$/.test(next)) {
  console.error("usage: bun run set-version <x.y.z>");
  process.exit(2);
}
const current = (JSON.parse(await Bun.file("omz-module.json").text()) as { version: string }).version;
const quoted = current.replaceAll(".", "\\\\.");
for (const file of FILES) {
  const text = await Bun.file(file).text();
  const out = text
    .replace(new RegExp(\`("version":\\\\s*)"\${quoted}"\`, "g"), \`$1"\${next}"\`)
    .replace(new RegExp(\`(version:\\\\s*)"\${quoted}"\`, "g"), \`$1"\${next}"\`)
    .replace(new RegExp(\`(-service:)\${quoted}\\\\b\`, "g"), \`$1\${next}\`);
  await Bun.write(file, out);
}
console.log(\`\${current} -> \${next}; build and import the image, then omzero modules update <id> ./omz-module.json\`);
`;

/** Writes scripts/set-version.ts into a scaffolded service module and names it in package.json. */
function addSetVersion(dir) {
  const script = join(dir, "scripts", "set-version.ts");
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, SET_VERSION);
  const pkgPath = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  pkg.scripts = { ...pkg.scripts, "set-version": "bun scripts/set-version.ts" };
  writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  return script;
}

/** A service module: a copy of examples/hello-service under the new id, next to the checkout's packages. */
export function scaffoldService(name, flags, log) {
  const repo = resolve(flags.repo ?? ".");
  requireRepo(repo);
  const example = join(repo, SERVICE_EXAMPLE);
  if (!existsSync(join(example, "omz-module.json"))) throw new UsageError(`${example} is missing; it is the template`);
  if (existsSync(join(repo, "server", "src", "modules", name))) {
    throw new UsageError(`${name} is a built-in module of the server; pick another id`);
  }
  const dir = resolve(flags.dir ?? name);
  if (existsSync(dir)) throw new UsageError(`${dir} exists already`);
  const title = checkTitle(flags.title ?? titleOf(name));
  const written = [];
  for (const file of serviceFiles(example)) {
    const out = join(dir, file.replaceAll("hello", name));
    const repoFromHere = relative(dirname(out), repo) || ".";
    mkdirSync(dirname(out), { recursive: true });
    const bytes = readFileSync(join(example, file));
    if (bytes.includes(0)) {
      writeFileSync(out, bytes);
    } else {
      let text = serviceText(bytes.toString("utf8"), name, title, repoFromHere);
      if (file === "README.md") text = text.replace(/\n/, `\n\nMade by create-module from examples/hello-service. Replace the greetings with your own records.\n`);
      writeFileSync(out, text);
    }
    written.push(out);
  }
  written.push(addSetVersion(dir));
  for (const path of written) log(`created ${relative(process.cwd(), path)}`);
  return { dir, image: `localhost/omz-${name}-service:0.1.0` };
}

/** A config API: a spec to edit and the command that creates it. */
export function scaffoldConfig(name, flags, log) {
  const path = resolve(flags.out ?? `${name}.json`);
  if (existsSync(path)) throw new UsageError(`${path} exists already`);
  const values = { SLUG: name, NAME: flags.title ?? titleOf(name) };
  writeFileSync(path, fill(readFileSync(join(TEMPLATES, "config", "spec.json.tmpl"), "utf8"), values));
  log(`created ${relative(process.cwd(), path)}`);
  return { path };
}
