// `omzero <tag> <op> [--<param> value]... [--data json|@file]`: commands made from the server's
// `/api/openapi.json`, cached per host.

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { Help } from "commander";

import { ApiError, UsageError, chain, context, find as findCause, usage } from "./errors.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { JsonError, asArray, asObject, get, isNull, isObject, parseJson, parseJsonBytes } from "./json.ts";
import type { Output } from "./render.ts";
import { Answer, Client, request } from "./client.ts";
import { answerSchema, withoutAdded } from "./added.ts";
import { BODY, Part, operations } from "../modules/mcp/index.ts";
import type { ApiRequest, Operation, Param } from "../modules/mcp/index.ts";

const FRESH_FOR_MS = 3600 * 1000;
/// Generated help wraps its text at this width.
const HELP_WIDTH = 80;

/// The words and flags after `omzero`, split up.
export interface Parsed {
  words: string[];
  flags: [string, string][];
  data?: string;
  output?: Output;
  refresh: Refresh;
  help: boolean;
}

export type Refresh = "WhenStale" | "Now";

/// `node:util.parseArgs` tokenizes; every `--x` without `=` then takes the next raw word, even one
/// starting with `-` or `--`. `--` alone is the flag named "", and `-x` other than `-h` is a word.
export function parse(args: string[]): Parsed {
  const parsed: Parsed = { words: [], flags: [], refresh: "WhenStale", help: false };
  let start = 0;
  scan: while (start < args.length) {
    const { tokens } = parseArgs({ args: args.slice(start), strict: false, allowPositionals: true, tokens: true });
    let last = -1;
    for (const token of tokens) {
      if (token.index === last) continue; // `-abc` is one token per letter at the same index
      last = token.index;
      const at = start + token.index;
      const arg = args[at] as string;
      const long =
        token.kind === "option-terminator" ||
        (token.kind === "option" && token.rawName.startsWith("--"));
      if (arg === "-h" || (long && ["--help", "--json", "--refresh"].includes(arg))) {
        if (arg === "--json") parsed.output = "Json";
        else if (arg === "--refresh") parsed.refresh = "Now";
        else parsed.help = true;
      } else if (!long) {
        parsed.words.push(arg);
      } else {
        const flag = arg.slice(2);
        const eq = flag.indexOf("=");
        if (eq < 0 && at + 1 >= args.length) throw usage(`--${flag} needs a value${valueHint(args)}`);
        const [name, value] = eq < 0 ? [flag, args[at + 1] as string] : [flag.slice(0, eq), flag.slice(eq + 1)];
        if (name === "data") parsed.data = value;
        else parsed.flags.push([name, value]);
        if (eq < 0) {
          start = at + 2; // the value may be `--`, which ends parseArgs' options: tokenize again
          continue scan;
        }
      }
    }
    break;
  }
  return parsed;
}

/// `_` and `-` become `.`, ASCII letters lower case.
export function normalize(text: string): string {
  return asciiLower(text.replace(/[_-]/g, "."));
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/// The operation named by the longest leading run of `words`, and the words left over.
export function find(ops: Operation[], words: string[]): [Operation, number] | undefined {
  for (let n = words.length; n >= 1; n--) {
    const name = normalize(words.slice(0, n).join("."));
    const found = ops.find((op) => normalize(op.id) === name);
    if (found !== undefined) {
      return [found, n];
    }
  }
  return undefined;
}

/// `--data` text, or the file it names after `@`, as JSON.
export function data(text: string): unknown {
  const json = text.startsWith("@") ? readToString(text.slice(1)) : text;
  try {
    return parseJson(json);
  } catch (error) {
    if (error instanceof JsonError) {
      throw usage(`--data is not JSON: ${error.message}`);
    }
    throw error;
  }
}

/// `fs::read_to_string(path).with_context(|| format!("reading {path}"))`.
function readToString(path: string): string {
  const bytes = readBytes(path);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw context(`reading ${path}`, error);
  }
}

/// `fs::read(path).with_context(|| format!("reading {path}"))`.
function readBytes(path: string): Uint8Array {
  try {
    return new Uint8Array(readFileSync(path));
  } catch (error) {
    throw context(`reading ${path}`, error);
  }
}

/// `--file <field>=@<path>`: the file at `path` as form field `field`.
export function filePart(text: string): Part {
  const at = text.indexOf("=@");
  if (at < 0) {
    throw usage(`--file takes <field>=@<path>, not ${text}`);
  }
  const field = text.slice(0, at);
  const path = text.slice(at + 2);
  const bytes = readBytes(path);
  const name = fileName(path) ?? path;
  return Part.file(field, name, null, bytes);
}

/// `Path::file_name`: the last normal component, none when it is `..` or there is none.
function fileName(path: string): string | undefined {
  const parts = path.split("/").filter((part, i) => part !== "" && (part !== "." || i === 0));
  const last = parts.at(-1);
  if (last === undefined || last === ".." || last === ".") {
    return undefined;
  }
  return last;
}

/// `omzero api`: a JSON body from `--data`, or a multipart form from `--file` and `--field`.
export function raw(
  method: string,
  path: string,
  dataText: string | undefined,
  files: string[],
  fields: string[],
): ApiRequest {
  if (files.length === 0 && fields.length === 0) {
    return request(method, path, dataText === undefined ? undefined : data(dataText));
  }
  const parts: Part[] = [];
  for (const text of fields) {
    const eq = text.indexOf("=");
    if (eq < 0) {
      throw usage(`--field takes <name>=<value>, not ${text}`);
    }
    parts.push(Part.text(text.slice(0, eq), text.slice(eq + 1)));
  }
  for (const text of files) {
    parts.push(filePart(text));
  }
  const api = request(method, path, undefined);
  api.body = { kind: "Form", parts };
  return api;
}

/// Builds the request for `op` from leftover words (path parameters in order), flags and `--data`.
/// For an upload, `--file <field>=@<path>` adds a file and `--<field> value` a text field.
export function build(
  op: Operation,
  positional: string[],
  flags: [string, string][],
  body: unknown,
): ApiRequest {
  const args: Record<string, unknown> = {};
  const pathParams = op.params.filter((p: Param) => p.location === "Path");
  let next = 0;
  for (const word of positional) {
    const param = pathParams[next++];
    if (param === undefined) {
      throw usage(`unexpected argument ${word}`);
    }
    set(args, param.name, word);
  }
  const fields: [string, unknown][] = op.form?.fields ?? [];
  const files: Part[] = [];
  for (const [flag, text] of flags) {
    if (flag === "file" && op.form !== null) {
      files.push(filePart(text));
      continue;
    }
    const candidates: [string, unknown][] = [
      ...op.params.map((p: Param): [string, unknown] => [p.name, p.schema]),
      ...fields,
    ];
    const found = candidates.find(([name]) => normalize(name) === normalize(flag));
    if (found === undefined) {
      throw usage(`unknown option --${flag} for ${op.id}`);
    }
    set(args, found[0], typed(found[1], text));
  }
  if (body !== undefined) {
    set(args, BODY, body);
  }
  try {
    return op.request(args, files);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // The request body is the MCP tool's `body` argument; on the command line it is `--data`.
    throw usage(message === `missing required argument \`${BODY}\`` ? "missing --data <json or @file>: this command needs a request body" : message);
  }
}

/// `Map::insert`, also for a key such as `__proto__`.
function set(map: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(map, key, { value, enumerable: true, writable: true, configurable: true });
}

export function typed(schema: unknown, text: string): unknown {
  if (kind(schema) === "string") {
    return text;
  }
  try {
    return parseJson(text);
  } catch {
    return text;
  }
}

/// `PathBuf::join` for Unix paths.
function join(dir: string, name: string): string {
  if (name.startsWith("/") || dir === "") {
    return name;
  }
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

/// `$XDG_CACHE_HOME/omegastar-zero`, else `~/.cache/omegastar-zero`.
export function cacheDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const xdg = env.XDG_CACHE_HOME;
  let dir: string | undefined;
  if (xdg !== undefined && xdg.startsWith("/")) {
    dir = xdg;
  } else if (env.HOME !== undefined) {
    dir = join(env.HOME, ".cache");
  }
  return dir === undefined ? undefined : join(dir, "omegastar-zero");
}

export function cacheFile(dir: string, baseUrl: string): string {
  const host = (baseUrl.split("://").at(-1) ?? baseUrl).replace(/\/+$/, "");
  const safe = Array.from(host)
    .map((c) => (/^[A-Za-z0-9.-]$/.test(c) ? c : "_"))
    .join("");
  return join(dir, `openapi-${safe}.json`);
}

/// Written less than an hour ago.
export function fresh(path: string, now: number = Date.now()): boolean {
  try {
    return now < statSync(path).mtimeMs + FRESH_FOR_MS;
  } catch {
    return false;
  }
}

/// The server's API description: the cached copy while it is fresh, else a new one, which is cached.
/// Help uses the cached copy of any age, with a note, when the server does not answer or refuses.
/// `offline` then says so.
async function spec(client: Client, refresh: Refresh, help: boolean): Promise<{ document: unknown; offline: boolean }> {
  const dir = cacheDir();
  const path = dir === undefined ? undefined : cacheFile(dir, client.base);
  if (refresh === "WhenStale" && path !== undefined && fresh(path)) {
    const cached = readCached(path);
    if (cached !== undefined) {
      return { document: cached.value, offline: false };
    }
  }
  let document: unknown;
  try {
    document = await client.send(request("GET", "/api/openapi.json", undefined), "Best");
  } catch (error) {
    const cached = help && path !== undefined ? readCached(path) : undefined;
    if (cached === undefined || path === undefined) throw error;
    const when = new Date(statSync(path).mtimeMs).toISOString();
    const why = findCause(error, ApiError)?.display().split("\n")[0] ?? chain(error);
    process.stderr.write(`note: ${why}; this help is from the copy cached at ${when} and may be out of date\n`);
    return { document: cached.value, offline: true };
  }
  if (path !== undefined && dir !== undefined) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch (error) {
      throw context(`creating ${dir}`, error);
    }
    try {
      writeFileSync(path, jsonText(sortKeys(document)));
    } catch (error) {
      throw context(`writing ${path}`, error);
    }
  }
  return { document, offline: false };
}

/// The cached document, when it reads and parses (`serde_json::from_slice`).
function readCached(path: string): { value: unknown } | undefined {
  try {
    return { value: parseJsonBytes(new Uint8Array(readFileSync(path))) };
  } catch {
    return undefined;
  }
}

/// `text` padded with spaces to `width` characters.
function pad(text: string, width: number): string {
  const length = Array.from(text).length;
  return length >= width ? text : text + " ".repeat(width - length);
}

/// The operations whose words start with `prefix`'s; all of them for an empty prefix.
function under(ops: Operation[], prefix: string): Operation[] {
  const normal = normalize(prefix);
  return ops.filter((op) => normal === "" || normalize(op.id).startsWith(`${normal}.`));
}

/// The commands under `prefix` with their summaries.
/// The summaries start in column 35, or further right when a command is longer than 31 characters.
/**
 * The error for words no operation answers to. Under a known module it lists that module's commands.
 * For a word that is no module, it lists the modules and points at the built-in commands, never an empty list.
 */
export function unknownCommand(ops: Operation[], words: readonly string[]): string {
  const first = words[0] ?? "";
  const commands = listing(ops, first);
  if (commands !== "no such commands") return `unknown command \`${words.join(" ")}\`. Commands:\n${commands}`;
  const modules = [...new Set(ops.map((op) => op.id.split(".")[0] ?? ""))].filter((m) => m !== "").toSorted();
  return [
    `unknown command \`${words.join(" ")}\`: \`${first}\` is neither a built-in command nor a module on this server.`,
    `Modules: ${modules.join(", ")}`,
    "`omzero --help` lists the built-in commands, and `omzero <module> --help` a module's commands.",
  ].join("\n");
}

/** Why every option of a module command takes a value, and where its options are listed. */
function valueHint(args: readonly string[]): string {
  const first = args.findIndex((one) => one.startsWith("-"));
  const words = args.slice(0, first < 0 ? args.length : first).slice(0, 3);
  const where = words.length === 0 ? "omzero <module> <command> --help" : `omzero ${words.join(" ")} --help`;
  return `: options of module commands are the operation's parameters, and each takes a value (\`${where}\` lists them)`;
}

export function listing(ops: Operation[], prefix: string): string {
  const names = under(ops, prefix).map((op): [string, string] => [wordsOf(op), op.summary]);
  const width = Math.max(32, ...names.map(([name]) => Array.from(name).length + 1));
  const lines = names.map(([name, summary]) => `  ${pad(name, width)} ${summary}`);
  return lines.length === 0 ? "no such commands" : lines.join("\n");
}

/// `omzero <module> --help`: what the module is, how to read one command's help, then its commands.
/// The module is described by the OpenAPI tag most of its operations carry.
export function moduleHelp(document: unknown, ops: Operation[], words: string[]): string {
  const listed = under(ops, words.join("."));
  if (words.length === 0 || listed.length === 0) return listing(ops, words.join("."));
  const name = words.join(" ");
  const about = aboutOf(document, new Set(listed.map((op) => op.id))) || "commands generated from the server's API";
  const head = new Help().boxWrap(`${name}: ${about}`, HELP_WIDTH);
  return `${head}\nHelp for one command: omzero ${name} <command> --help\n\n${listing(ops, words.join("."))}`;
}

/// The description of the tag most of the operations `ids` names carry, from the document's `tags`.
function aboutOf(document: unknown, ids: Set<string>): string {
  const counts = new Map<string, number>();
  for (const item of Object.values(asObject(get(document, "paths")) ?? {})) {
    for (const op of Object.values(asObject(item) ?? {})) {
      const id = get(op, "operationId");
      if (typeof id !== "string" || !ids.has(id)) continue;
      for (const tag of asArray(get(op, "tags")) ?? []) {
        if (typeof tag === "string") counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
  }
  const top = [...counts].toSorted((a, b) => b[1] - a[1])[0]?.[0];
  const tag = (asArray(get(document, "tags")) ?? []).find((t) => get(t, "name") === top);
  const description = get(tag, "description");
  return typeof description === "string" ? description : "";
}

/// The command words of an operation: `crm.deals.create` is `crm deals create`.
function wordsOf(op: Operation): string {
  return op.id.replace(/[._]/g, " ");
}


/// How to call one operation, read from its OpenAPI.
/// It shows the usage line, the summary, the method and path, the description, the path parameters and the options.
/// A JSON body adds its top-level fields and an example call.
/// commander's help formatter lays it out, as for the built-in commands, wrapped at 80 columns.
export function usageOf(op: Operation): string {
  const help = new Help();
  help.helpWidth = HELP_WIDTH;
  const words = wordsOf(op);
  const pathParams = op.params.filter((p: Param) => p.location === "Path");
  const options: [string, string][] = op.params
    .filter((p: Param) => p.location === "Query")
    .map((p: Param) => [
      `--${p.name} <${valueName(p.schema)}>`,
      sentences(p.required === "Yes" ? "Required" : "", p.description ?? describedBy(p.schema), allowed(p.schema)),
    ]);
  const fields = op.body === null ? [] : bodyFields(op.body.schema);
  if (op.body !== null) {
    const required = op.body.required === "Yes" && op.form === null ? "Required" : "";
    options.push(["--data <json or @file>", sentences(required, "The request body as JSON text or @file")]);
  }
  if (op.form !== null) {
    for (const field of op.form.files) {
      options.push([`--file ${field}=@<path>`, "A file to upload"]);
    }
    for (const [name, schema] of op.form.fields) {
      options.push([`--${name} <${valueName(schema)}>`, sentences(describedBy(schema), allowed(schema))]);
    }
  }
  const synopsis = ["Usage: omzero", words, ...(options.length > 0 ? ["[options]"] : []), ...pathParams.map((p: Param) => `<${p.name}>`)];
  const head = [op.summary, `${op.method} ${op.path}`].filter((text) => text !== "").join("\n");
  const out = [synopsis.join(" "), "", help.boxWrap(head, HELP_WIDTH), ""];
  if (op.description !== "") out.push(help.boxWrap(op.description, HELP_WIDTH), "");
  const args: [string, string][] = pathParams.map((p: Param) => [p.name, p.description ?? describedBy(p.schema)]);
  if (args.some(([, about]) => about !== "")) out.push(...section(help, "Arguments:", args));
  out.push(...section(help, "Options:", options), ...section(help, "Body fields:", fields));
  if (op.body !== null && fields.length > 0) {
    const placeholders = pathParams.map((p: Param) => ` <${p.name}>`).join("");
    out.push("Example:", ...example(`  omzero ${words}${placeholders} --data '`, op.body.schema), "");
  }
  return out.join("\n").trimEnd();
}

/// A heading and its items, each term padded to the widest one and its text wrapped beside it.
function section(help: Help, heading: string, items: [string, string][]): string[] {
  const width = Math.max(0, ...items.map(([term]) => help.displayWidth(term)));
  return help.formatItemList(heading, items.map(([term, about]) => help.formatItem(term, width, about, help)), help);
}

/// Parts joined into one text: one part as it is, several as sentences ending in one period each.
function sentences(...parts: string[]): string {
  const kept = parts.map((part) => part.trim()).filter((part) => part !== "");
  return kept.length < 2 ? (kept[0] ?? "") : `${kept.map((part) => part.replace(/\.$/, "")).join(". ")}.`;
}

/// The members of a `oneOf`, `anyOf` or `allOf`, as a nullable, a union or a composed schema has them.
function members(schema: unknown): unknown[] {
  return ["oneOf", "anyOf", "allOf"].flatMap((key) => {
    const list = get(schema, key);
    return Array.isArray(list) ? list : [];
  });
}

/// A schema's own description, else the first one among its members.
function describedBy(schema: unknown): string {
  const own = get(schema, "description");
  if (typeof own === "string") return own;
  return members(schema).map(describedBy).find((text) => text !== "") ?? "";
}

/// The value an option takes: its type, or the format of a string such as `uuid` or `date`.
/// A schema without a type takes a `string`, sent as it is written (see [`typed`]).
function valueName(schema: unknown): string {
  const names = typeNames(schema);
  const format = get(schema, "format");
  if (names.length === 0) return "string";
  return names.join() === "string" && typeof format === "string" ? format : names.join(" or ");
}

/// The type to show: `string (uuid)`, `integer`, `array of string`, `string or number`; `null` left out.
function typeName(schema: unknown): string {
  const names = typeNames(schema);
  const format = get(schema, "format");
  if (names.length === 1 && names[0] === "string" && typeof format === "string") return `string (${format})`;
  return names.length === 0 ? "any" : names.join(" or ");
}

function typeNames(schema: unknown): string[] {
  const type = get(schema, "type");
  const own = typeof type === "string" ? [type] : Array.isArray(type) ? type.filter((t): t is string => typeof t === "string") : [];
  const named = own.map((t) => (t === "array" ? `array of ${typeNames(get(schema, "items"))[0] ?? "any"}` : t));
  const all = [...named, ...members(schema).flatMap(typeNames)].filter((t) => t !== "null");
  if (all.length === 0 && get(schema, "properties") !== undefined) return ["object"];
  return [...new Set(all)];
}

/// The values an enum allows (its members' and, for an array, its items' too), `null` left out.
function enumValues(schema: unknown): unknown[] {
  const own = get(schema, "enum");
  const values = [...(Array.isArray(own) ? own : []), ...members(schema).flatMap(enumValues)];
  if (values.length === 0 && get(schema, "items") !== undefined) return enumValues(get(schema, "items"));
  return values.filter((value) => value !== null);
}

/// `One of: a, b, c`, or nothing for a schema without an enum.
function allowed(schema: unknown): string {
  const values = enumValues(schema).map((value) => (typeof value === "string" && value !== "" ? value : jsonText(value)));
  return values.length === 0 ? "" : `One of: ${[...new Set(values)].join(", ")}`;
}

/// The object a body schema describes: the schema itself, or the member of a nullable one with properties.
function objectOf(schema: unknown): unknown {
  if (isObject(get(schema, "properties"))) return schema;
  return members(schema).find((member) => isObject(get(member, "properties")));
}

/// The top-level fields of a JSON body, the required ones first: type, `required`, description and enum.
/// A nested object or array is one line too, its fields left out.
function bodyFields(schema: unknown): [string, string][] {
  const object = objectOf(schema);
  const properties = asObject(get(object, "properties")) ?? {};
  const needed = requiredOf(object).filter((name) => Object.hasOwn(properties, name));
  const names = [...needed, ...Object.keys(properties).filter((name) => !needed.includes(name))];
  return names.map((name) => {
    const field = properties[name];
    const type = needed.includes(name) ? `${typeName(field)}, required` : typeName(field);
    return [name, sentences(type, describedBy(field), allowed(field))];
  });
}

function requiredOf(schema: unknown): string[] {
  const list = get(schema, "required");
  return Array.isArray(list) ? list.filter((name): name is string => typeof name === "string") : [];
}

/// The call that sends every required field (or the first field when none is): `--data '{"name": "…"}'`.
/// A long one breaks between fields, which a shell keeps inside the quotes and JSON allows.
function example(start: string, schema: unknown): string[] {
  const object = objectOf(schema);
  const properties = asObject(get(object, "properties")) ?? {};
  const needed = requiredOf(object).filter((name) => Object.hasOwn(properties, name));
  const names = needed.length > 0 ? needed : Object.keys(properties).slice(0, 1);
  const lines: string[] = [];
  let line = `${start}{`;
  names.forEach((name, i) => {
    const entry = `${jsonText(name)}: ${jsonText(sample(properties[name]))}`.replaceAll("'", "'\\''");
    const text = i === names.length - 1 ? `${entry}}'` : `${entry},`;
    const first = line.endsWith("{");
    if (!first && line.length + 1 + text.length > HELP_WIDTH) {
      lines.push(line);
      line = `    ${text}`;
    } else {
      line = first ? `${line}${text}` : `${line} ${text}`;
    }
  });
  return [...lines, line];
}

/// Help that cannot be read because no server answers and nothing is cached says where module commands
/// come from and how to reach a server. The error, its exit code and its stream stay as they were.
async function serverHint<T>(help: boolean, f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (error) {
    if (!help || findCause(error, UsageError) !== undefined) throw error;
    const hint =
      "module commands and their help come from the server's API description, read once and then cached. " +
      "Reach a server with `omzero login <url>` or OMZ_URL=<url>, then ask again";
    const api = findCause(error, ApiError);
    if (api !== undefined) {
      throw new ApiError(api.status, api.code, api.message, api.hint === "" ? hint : `${api.hint}\nhint: ${hint}`);
    }
    // oxlint-disable-next-line preserve-caught-error -- the text already holds the whole chain; a cause would print it twice
    throw new Error(`${chain(error)}\nhint: ${hint}`);
  }
}

/// A refused command line gets a hint at the command's help; anything else passes through as it is.
function withHelpHint<T>(op: Operation, f: () => T): T {
  try {
    return f();
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    throw usage(`${error.message}\nhint: \`omzero ${wordsOf(op)} --help\` shows how to call it`);
  }
}

/// A value of the field's type: its first enum value, its default or minimum, `"…"`, 0, true, [] or {}.
function sample(schema: unknown): unknown {
  const [first] = enumValues(schema);
  if (first !== undefined) return first;
  const preset = [schema, ...members(schema)].map((s) => get(s, "default") ?? get(s, "minimum")).find((v) => !isNull(v));
  if (preset !== undefined) return preset;
  const type = typeNames(schema)[0] ?? "";
  if (type === "integer" || type === "number") return 0;
  if (type === "boolean") return true;
  if (type.startsWith("array")) return [];
  return type === "object" ? {} : "…";
}

export function kind(schema: unknown): string {
  const type = get(schema, "type");
  return typeof type === "string" ? type : "string";
}

/// Runs a generated command.
export async function run(args: string[], defaultOutput: Output): Promise<void> {
  const parsed = parse(args);
  const { client, got, ops } = await serverHint(parsed.help, async () => {
    const loaded = await Client.loadFromEnv();
    // A command the cached copy lacks may be new on the server: fetch it again.
    // Help for a module the cached copy lists reads it as it is.
    const known = (list: Operation[]) =>
      find(list, parsed.words) !== undefined || (parsed.help && under(list, parsed.words.join(".")).length > 0);
    const first = await spec(loaded, parsed.refresh, parsed.help);
    const listed = operations(first.document);
    if (known(listed) || parsed.refresh === "Now" || first.offline) return { client: loaded, got: first, ops: listed };
    const fetched = await spec(loaded, "Now", parsed.help);
    return { client: loaded, got: fetched, ops: operations(fetched.document) };
  });
  const doc = got.document;
  if (parsed.help) {
    const found = find(ops, parsed.words);
    const text = found !== undefined ? usageOf(found[0]) : moduleHelp(doc, ops, parsed.words);
    process.stdout.write(`${text}\n`);
    return;
  }
  const found = find(ops, parsed.words);
  if (found === undefined) {
    throw usage(unknownCommand(ops, parsed.words));
  }
  const [op, used] = found;
  const req = withHelpHint(op, () => {
    const body = parsed.data === undefined ? undefined : data(parsed.data);
    return build(op, parsed.words.slice(used), parsed.flags, body);
  });
  const answer = await client.sendAnswer(req, "Best");
  const output = parsed.output ?? defaultOutput;
  // Tables and field views keep the columns and lines v0.2.5 printed; --json shows every property.
  const shown =
    output === "Human" && answer.kind === "Json" ? Answer.json(withoutAdded(answer.value, answerSchema(doc, op.method, op.path), doc)) : answer;
  await shown.print(output);
  const done = doneLine(op, output, answer.kind === "Json" && answer.value === null, process.stderr.isTTY === true);
  if (done !== undefined) process.stderr.write(`${done}\n`);
}

/**
 * A delete answers with nothing, so on a terminal a line on standard error says it worked.
 * Standard output stays empty, as in v0.2.5, and scripts see no new line.
 */
export function doneLine(op: Operation, output: Output, empty: boolean, terminal: boolean): string | undefined {
  if (op.method !== "DELETE" || output !== "Human" || !empty || !terminal) return undefined;
  return `${op.summary === "" ? op.id : op.summary.replace(/\.$/, "")}: done.`;
}
