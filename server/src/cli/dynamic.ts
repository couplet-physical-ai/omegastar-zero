// `omzero <tag> <op> [--<param> value]... [--data json|@file]`: commands made from the server's
// `/api/openapi.json`, cached per host.

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { context, usage } from "./errors.ts";
import { jsonText, sortKeys } from "../core/json.ts";
import { JsonError, get, parseJson, parseJsonBytes } from "./json.ts";
import type { Output } from "./render.ts";
import { Client, request } from "./client.ts";
import { BODY, Part, operations } from "../modules/mcp/index.ts";
import type { ApiRequest, Operation, Param } from "../modules/mcp/index.ts";

const FRESH_FOR_MS = 3600 * 1000;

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
        if (eq < 0 && at + 1 >= args.length) throw usage(`--${flag} needs a value`);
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
    throw usage(error instanceof Error ? error.message : String(error));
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

async function spec(client: Client, refresh: Refresh): Promise<unknown> {
  const dir = cacheDir();
  const path = dir === undefined ? undefined : cacheFile(dir, client.base);
  if (refresh === "WhenStale" && path !== undefined && fresh(path)) {
    const cached = readCached(path);
    if (cached !== undefined) {
      return cached.value;
    }
  }
  const document = await client.send(request("GET", "/api/openapi.json", undefined), "Best");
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
  return document;
}

/// The cached document, when it reads and parses (`serde_json::from_slice`).
function readCached(path: string): { value: unknown } | undefined {
  try {
    return { value: parseJsonBytes(new Uint8Array(readFileSync(path))) };
  } catch {
    return undefined;
  }
}

/// Rust `format!("{:32}", text)`: padded with spaces to 32 characters.
function pad32(text: string): string {
  const length = Array.from(text).length;
  return length >= 32 ? text : text + " ".repeat(32 - length);
}

export function listing(ops: Operation[], prefix: string): string {
  const normal = normalize(prefix);
  const lines = ops
    .filter((op) => normal === "" || normalize(op.id).startsWith(`${normal}.`))
    .map((op) => `  ${pad32(op.id.replace(/[._]/g, " "))} ${op.summary}`);
  return lines.length === 0 ? "no such commands" : lines.join("\n");
}

/// How to call one operation: its words, path parameters in order, options and body.
export function usageOf(op: Operation): string {
  const words = op.id.replace(/[._]/g, " ");
  const pathParams = op.params.filter((p: Param) => p.location === "Path").map((p: Param) => `<${p.name}>`);
  const lines = [
    `${words} ${pathParams.join(" ")}`.trimEnd(),
    `  ${op.summary}`,
    `  ${op.method} ${op.path}`,
  ];
  for (const param of op.params.filter((p: Param) => p.location === "Query")) {
    const k = kind(param.schema);
    const required = param.required === "Yes" ? " (required)" : "";
    const about = param.description ?? "";
    lines.push(`  --${param.name} <${k}>${required}  ${about}`.trimEnd());
  }
  if (op.body !== null) {
    const required = op.body.required === "Yes" && op.form === null ? " (required)" : "";
    lines.push(`  --data <json or @file>${required}  the request body`);
  }
  if (op.form !== null) {
    for (const field of op.form.files) {
      lines.push(`  --file ${field}=@<path>  upload a file`);
    }
    for (const [name, schema] of op.form.fields) {
      lines.push(`  --${name} <${kind(schema)}>`);
    }
  }
  return lines.join("\n");
}

export function kind(schema: unknown): string {
  const type = get(schema, "type");
  return typeof type === "string" ? type : "string";
}

/// Runs a generated command.
export async function run(args: string[], defaultOutput: Output): Promise<void> {
  const parsed = parse(args);
  const client = await Client.loadFromEnv();
  let ops = operations(await spec(client, parsed.refresh));
  if (find(ops, parsed.words) === undefined && parsed.refresh === "WhenStale") {
    ops = operations(await spec(client, "Now"));
  }
  if (parsed.help) {
    const found = find(ops, parsed.words);
    const text = found !== undefined ? usageOf(found[0]) : listing(ops, parsed.words.join("."));
    process.stdout.write(`${text}\n`);
    return;
  }
  const found = find(ops, parsed.words);
  if (found === undefined) {
    const first = parsed.words[0] ?? "";
    throw usage(
      `unknown command \`${parsed.words.join(" ")}\`. Commands:\n${listing(ops, first)}`,
    );
  }
  const [op, used] = found;
  const body = parsed.data === undefined ? undefined : data(parsed.data);
  const req = build(op, parsed.words.slice(used), parsed.flags, body);
  const answer = await client.sendAnswer(req, "Best");
  await answer.print(parsed.output ?? defaultOutput);
}
