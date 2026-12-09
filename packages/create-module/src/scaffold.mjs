// Scaffolds a module of one of three kinds. Plain Node, no dependencies, so `npx` and `bunx` run it as is.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
export const KINDS = ["rust", "plugin", "config"];
export const SDK_RELEASE = "https://github.com/couplet-physical-ai/omegastar-zero/releases/latest/download/omegastar-zero-sdk.tgz";

const FIRST_ADDED_BLOCK = 10000;
const LAST_ADDED_BLOCK = 19000;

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
  if (kind === "rust" && !/^[a-z][a-z0-9]{1,29}$/.test(name)) {
    return "a Rust module id is 2-30 lowercase letters and digits, starting with a letter, such as tasks";
  }
  if (kind === "plugin" && !/^[a-z][a-z0-9-]{0,40}$/.test(name)) {
    return "a plugin name is lowercase letters, digits and dashes, such as board";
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

/** The first free migration block of 1000 for an added module, from the range table in AGENTS.md. */
export function nextBlock(agents) {
  const taken = [...agents.matchAll(/^\|\s*(\d+) to (\d+)\s*\|/gm)]
    .map((m) => [Number(m[1]), Number(m[2])])
    .filter(([start, end]) => start >= FIRST_ADDED_BLOCK && end - start === 999)
    .map(([start]) => start);
  for (let block = FIRST_ADDED_BLOCK; block <= LAST_ADDED_BLOCK; block += 1000) {
    if (!taken.includes(block)) return block;
  }
  throw new UsageError("every migration block from 10000 to 19999 is taken");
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

/** The one-line registrations a Rust module needs, each with its file and where it goes. */
export function rustEdits(id, name, block) {
  return [
    {
      file: "Cargo.toml",
      line: `omz-${id} = { path = "crates/omz-${id}" }`,
      after: /^omz-[a-z0-9-]+ = \{ path = "crates\//,
      where: "under [workspace.dependencies]",
    },
    {
      file: "crates/omz-server/Cargo.toml",
      line: `omz-${id}.workspace = true`,
      after: /^omz-[a-z0-9-]+\.workspace = true$/,
      where: "under [dependencies]",
    },
    {
      file: "crates/omz-server/src/modules.rs",
      line: `        omz_${id}::spec(),`,
      after: /^\s*omz_[a-z0-9_]+::spec\(\),$/,
      where: "in the list returned by all()",
    },
    {
      file: "app/src/modules/registry.ts",
      line: `  { id: "${id}", name: "${name}", path: "/${id}", page: lazy(() => import("./${id}")) },`,
      after: /^\s*\{ id: "[^"]+", .*\},$/,
      where: "in the modules list",
    },
    {
      file: "AGENTS.md",
      line: `| ${block} to ${block + 999} | \`omz-${id}\` |`,
      before: /^\|\s*10000 to 19999\s*\|/,
      after: /^\|\s*\d+ to \d+\s*\|/,
      where: "in the migration range table",
    },
  ];
}

function requireRepo(repo) {
  const marks = ["Cargo.toml", "AGENTS.md", "crates/omz-server/src/modules.rs", "app/src/modules/registry.ts"];
  const missing = marks.filter((mark) => !existsSync(join(repo, mark)));
  if (missing.length > 0) {
    throw new UsageError(
      `${repo} is not an Omegastar Zero checkout (no ${missing.join(", ")}). Run this from the repository root or pass --repo.`,
    );
  }
}

/** A Rust module: the crate, its migration, the app page, and the shared one-line registrations. */
export function scaffoldRust(name, flags, log) {
  const repo = resolve(flags.repo ?? ".");
  requireRepo(repo);
  const crate = join(repo, "crates", `omz-${name}`);
  const page = join(repo, "app", "src", "modules", name);
  for (const path of [crate, page]) {
    if (existsSync(path)) throw new UsageError(`${path} exists already`);
  }
  const block = flags.block ? Number(flags.block) : nextBlock(readFileSync(join(repo, "AGENTS.md"), "utf8"));
  if (!Number.isInteger(block) || block < FIRST_ADDED_BLOCK || block > LAST_ADDED_BLOCK || block % 1000 !== 0) {
    throw new UsageError("--block is a multiple of 1000 from 10000 to 19000");
  }
  const title = flags.title ?? titleOf(name);
  const values = { ID: name, NAME: title, PASCAL: pascalOf(name), CRATE: `omz-${name}`, BLOCK: String(block), BLOCK_END: String(block + 999) };
  if (flags["dry-run"]) {
    log(`would create crates/omz-${name} with migrations from ${block} and app/src/modules/${name}`);
    return { manual: rustEdits(name, title, block) };
  }
  const written = copyTemplate(join(TEMPLATES, "rust", "crate"), crate, values);
  copyTemplate(join(TEMPLATES, "rust", "app"), page, values, written);
  for (const path of written) log(`created ${relative(repo, path)}`);
  const manual = [];
  for (const edit of rustEdits(name, title, block)) {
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
  formatCrate(repo, name, log);
  return { manual, block };
}

/** Runs `cargo fmt` on the new crate, so line wrapping fits its id; skipped when cargo is not there. */
function formatCrate(repo, name, log) {
  const fmt = spawnSync("cargo", ["fmt", "-p", `omz-${name}`], { cwd: repo, stdio: "ignore", timeout: 120_000 });
  if (fmt.status !== 0) log(`note: run \`cargo fmt -p omz-${name}\` once the registrations are in place`);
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

/** A config API: a spec to edit and the command that creates it. */
export function scaffoldConfig(name, flags, log) {
  const path = resolve(flags.out ?? `${name}.json`);
  if (existsSync(path)) throw new UsageError(`${path} exists already`);
  const values = { SLUG: name, NAME: flags.title ?? titleOf(name) };
  writeFileSync(path, fill(readFileSync(join(TEMPLATES, "config", "spec.json.tmpl"), "utf8"), values));
  log(`created ${relative(process.cwd(), path)}`);
  return { path };
}
