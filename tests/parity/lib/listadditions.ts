// The --list-additions mode: one flat JSON document of every named addition of this release on top of v0.2.5.
// It reads golden/added-0.3.0.json and golden/migrations-added.json, and the SQL of each added migration.
// A release script diffs the document against its rule file, so the output is sorted and has no timestamps.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ADDED_FILE, loadOpenApiAdded, type OpenApiAdded } from "./added.ts";
import { parseCliAdded } from "./clisurface.ts";
import { asArray, asObject, isObject, parseJson, type Json, type JsonObject } from "./json.ts";
import { addedTools } from "./mcp.ts";
import { goldenMigrations, scanMigrations, type FoundMigration, type GoldenMigration } from "./migrations.ts";
import { METHODS } from "./openapi.ts";

export const MIGRATIONS_ADDED_FILE = "migrations-added.json";
export const LIST_FORMAT = 1;
const SOURCE = `tests/parity/golden/${ADDED_FILE} + golden/${MIGRATIONS_ADDED_FILE} + migration files`;

// SQL: a small parser for the statements the added migrations use.

/** One SQL token. Comments and whitespace are gone, and a quoted identifier keeps its exact text. */
interface Token {
  kind: "word" | "ident" | "string" | "punct" | "other";
  text: string;
}

/** The end of a quoted run that starts at `start` (the opening quote), with the doubled quote as escape. */
function quotedEnd(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      if (sql[i + 1] === quote) i += 2;
      else return i + 1;
    } else i++;
  }
  throw new Error(`unterminated ${quote} quote`);
}

/** The end of a nested block comment that starts at `start`. */
function commentEnd(sql: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < sql.length) {
    if (sql.startsWith("/*", i)) {
      depth++;
      i += 2;
    } else if (sql.startsWith("*/", i)) {
      depth--;
      i += 2;
      if (depth === 0) return i;
    } else i++;
  }
  throw new Error("unterminated block comment");
}

/** SQL text as tokens, without comments: `--` lines and nested block comments. */
export function tokenize(sql: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const c = sql[i] ?? "";
    if (/\s/.test(c)) {
      i++;
    } else if (sql.startsWith("--", i)) {
      const eol = sql.indexOf("\n", i);
      i = eol < 0 ? sql.length : eol + 1;
    } else if (sql.startsWith("/*", i)) {
      i = commentEnd(sql, i);
    } else if (c === "'") {
      const end = quotedEnd(sql, i, "'");
      tokens.push({ kind: "string", text: sql.slice(i, end) });
      i = end;
    } else if (c === '"') {
      const end = quotedEnd(sql, i, '"');
      tokens.push({ kind: "ident", text: sql.slice(i + 1, end - 1).replaceAll('""', '"') });
      i = end;
    } else if (c === "$" && /^\$[A-Za-z_]*\$/.test(sql.slice(i))) {
      const tag = /^\$[A-Za-z_]*\$/.exec(sql.slice(i))?.[0] ?? "$$";
      const close = sql.indexOf(tag, i + tag.length);
      if (close < 0) throw new Error(`unterminated ${tag} quote`);
      tokens.push({ kind: "string", text: sql.slice(i, close + tag.length) });
      i = close + tag.length;
    } else if (/[A-Za-z_]/.test(c)) {
      const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(sql.slice(i))?.[0] ?? c;
      tokens.push({ kind: "word", text: word });
      i += word.length;
    } else if ("(),;.".includes(c)) {
      tokens.push({ kind: "punct", text: c });
      i++;
    } else {
      tokens.push({ kind: "other", text: c });
      i++;
    }
  }
  return tokens;
}

/** The statements of a token list, split at each `;`. Empty statements are dropped. */
function statements(tokens: Token[]): Token[][] {
  const out: Token[][] = [[]];
  for (const t of tokens) {
    if (t.kind === "punct" && t.text === ";") out.push([]);
    else out.at(-1)?.push(t);
  }
  return out.filter((s) => s.length > 0);
}

/** The parts of a token list split at the commas outside parentheses. */
function topLevelParts(tokens: Token[]): Token[][] {
  const out: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (t.kind === "punct" && t.text === "(") depth++;
    if (t.kind === "punct" && t.text === ")") depth--;
    if (depth === 0 && t.kind === "punct" && t.text === ",") out.push([]);
    else out.at(-1)?.push(t);
  }
  return out.filter((p) => p.length > 0);
}

/** A table element or an ALTER TABLE ADD that starts with one of these is a constraint, not a column. */
const CONSTRAINT_WORDS = new Set(["constraint", "primary", "unique", "foreign", "check", "exclude", "like"]);

/** Statements that change rows or nothing the list names (data, defaults, NOT NULL). */
const DATA_WORDS = new Set(["insert", "update", "delete", "select", "with"]);

/** A cursor over one statement's tokens. */
class Reader {
  private i = 0;

  constructor(private readonly tokens: Token[]) {}

  /** The next tokens are these words (case-insensitive); they are consumed when they are. */
  take(...words: string[]): boolean {
    const match = words.every((w, k) => {
      const t = this.tokens[this.i + k];
      return t?.kind === "word" && t.text.toLowerCase() === w;
    });
    if (match) this.i += words.length;
    return match;
  }

  /** The next token is this punctuation; consumed when it is. */
  punct(mark: string): boolean {
    const t = this.tokens[this.i];
    if (t?.kind !== "punct" || t.text !== mark) return false;
    this.i++;
    return true;
  }

  /** An identifier: a bare word folds to lower case as PostgreSQL does, a quoted one stays as written. */
  ident(): string | undefined {
    const t = this.tokens[this.i];
    if (t?.kind === "word") {
      this.i++;
      return t.text.toLowerCase();
    }
    if (t?.kind === "ident") {
      this.i++;
      return t.text;
    }
    return undefined;
  }

  /** `[schema.]name`. An unqualified name is in schema public, the default search path. */
  qualified(): { schema: string; table: string } | undefined {
    const first = this.ident();
    if (first === undefined) return undefined;
    if (!this.punct(".")) return { schema: "public", table: first };
    const second = this.ident();
    return second === undefined ? undefined : { schema: first, table: second };
  }

  /** The next word without consuming it, in lower case. */
  peekWord(): string | undefined {
    const t = this.tokens[this.i];
    return t?.kind === "word" ? t.text.toLowerCase() : undefined;
  }

  /** The tokens of the parenthesised group that starts here, without its outer parentheses. */
  group(): Token[] | undefined {
    if (!this.punct("(")) return undefined;
    const start = this.i;
    let depth = 1;
    while (this.i < this.tokens.length) {
      const t = this.tokens[this.i];
      this.i++;
      if (t?.kind === "punct" && t.text === "(") depth++;
      if (t?.kind === "punct" && t.text === ")" && --depth === 0) return this.tokens.slice(start, this.i - 1);
    }
    return undefined;
  }

  rest(): Token[] {
    return this.tokens.slice(this.i);
  }
}

/** What one migration's SQL creates and adds. */
export interface SqlAdditions {
  tables: { schema: string; table: string; columns: string[] }[];
  columns: { schema: string; table: string; column: string }[];
  indexes: { schema: string; table: string; index: string }[];
  /** Statements the parser does not model: the start of each, whitespace collapsed. */
  unparsed: string[];
}

/** The first words of a statement, for a report line. */
function head(tokens: Token[]): string {
  const joined = tokens.map((t) => (t.kind === "ident" ? `"${t.text}"` : t.text)).join(" ");
  return joined.length > 100 ? `${joined.slice(0, 99)}…` : joined;
}

/** The column a table element or an ADD action names, or undefined for a constraint. */
function columnName(part: Token[]): string | undefined {
  const r = new Reader(part);
  const word = r.peekWord();
  if (word !== undefined && CONSTRAINT_WORDS.has(word)) return undefined;
  return r.ident();
}

function createTable(r: Reader, out: SqlAdditions, tokens: Token[]): void {
  r.take("if", "not", "exists");
  const name = r.qualified();
  const body = name === undefined ? undefined : r.group();
  if (name === undefined || body === undefined) {
    out.unparsed.push(head(tokens));
    return;
  }
  const columns: string[] = [];
  for (const part of topLevelParts(body)) {
    const column = columnName(part);
    if (column !== undefined) columns.push(column);
  }
  out.tables.push({ ...name, columns });
}

function alterTable(r: Reader, out: SqlAdditions, tokens: Token[]): void {
  r.take("if", "exists");
  r.take("only");
  const name = r.qualified();
  if (name === undefined) {
    out.unparsed.push(head(tokens));
    return;
  }
  for (const action of topLevelParts(r.rest())) {
    const a = new Reader(action);
    if (!a.take("add")) continue;
    a.take("column");
    a.take("if", "not", "exists");
    const column = columnName(a.rest());
    if (column !== undefined) out.columns.push({ ...name, column });
  }
}

function createIndex(r: Reader, out: SqlAdditions, tokens: Token[]): void {
  r.take("concurrently");
  r.take("if", "not", "exists");
  // An index without a name gets one PostgreSQL makes up: the list cannot name it.
  const index = r.peekWord() === "on" ? undefined : r.ident();
  const on = r.take("on");
  r.take("only");
  const name = on ? r.qualified() : undefined;
  if (index === undefined || name === undefined) {
    out.unparsed.push(head(tokens));
    return;
  }
  out.indexes.push({ ...name, index });
}

/**
 * The tables, added columns and indexes of one migration's SQL,
 * from CREATE TABLE, ALTER TABLE … ADD [COLUMN] and CREATE [UNIQUE] INDEX. Rows are skipped. So are the other ALTER TABLE actions, which add no name. Any other
 * statement goes to `unparsed`.
 */
export function parseMigrationSql(sql: string): SqlAdditions {
  const out: SqlAdditions = { tables: [], columns: [], indexes: [], unparsed: [] };
  for (const tokens of statements(tokenize(sql))) {
    const r = new Reader(tokens);
    if (r.take("create")) {
      if (r.take("unique")) {
        if (r.take("index")) createIndex(r, out, tokens);
        else out.unparsed.push(head(tokens));
        continue;
      }
      if (r.take("index")) {
        createIndex(r, out, tokens);
        continue;
      }
      r.take("global");
      r.take("local");
      if (!r.take("temporary")) r.take("temp");
      r.take("unlogged");
      if (r.take("table")) createTable(r, out, tokens);
      else out.unparsed.push(head(tokens));
    } else if (r.take("alter", "table")) {
      alterTable(r, out, tokens);
    } else if (!DATA_WORDS.has(r.peekWord() ?? "")) {
      out.unparsed.push(head(tokens));
    }
  }
  return out;
}

// The document.

export interface ListOptions {
  golden: string;
  /** Where the migration files are: searched recursively by file name. */
  migrations: string;
}

export interface Listing {
  doc: JsonObject;
  /** Added migrations without a file, and statements the SQL parser does not model: either makes the run fail. */
  ok: boolean;
}

/** Code-point order, stable across locales. */
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Sorts by the keys in order: strings in code-point order, numbers by value. */
function byKeys<T>(list: T[], key: (item: T) => (string | number)[]): T[] {
  return list.toSorted((x, y) => {
    const a = key(x);
    const b = key(y);
    for (let k = 0; k < a.length; k++) {
      const p = a[k] ?? "";
      const q = b[k] ?? "";
      const d = typeof p === "number" && typeof q === "number" ? p - q : compare(String(p), String(q));
      if (d !== 0) return d;
    }
    return 0;
  });
}

/** A copy of a JSON value whose object keys are in code-point order at every depth. */
function sortedKeys(value: Json): Json {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (!isObject(value)) return value;
  const out: JsonObject = {};
  for (const key of Object.keys(value).toSorted(compare)) out[key] = sortedKeys(value[key] ?? null);
  return out;
}

/** A member that should be a string, or "" for sorting when it is not. */
function text(value: Json | undefined): string {
  return typeof value === "string" ? value : "";
}

function sortedStrings(value: Json | undefined): string[] {
  return asArray(value)
    .filter((x): x is string => typeof x === "string")
    .toSorted(compare);
}

/** A frame's number: the frame itself, or its `n`. */
function frameNumber(frame: Json): number {
  return typeof frame === "number" ? frame : Number(asObject(frame).n);
}

function tableKey(schema: string, table: string): string {
  return `${schema}.${table}`;
}

/** Prose members: they explain an addition and are no part of it. */
const PROSE = new Set(["about", "reason", "ref"]);

function withoutProse(value: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !PROSE.has(key)));
}

/** A value without its prose members, keys sorted. */
function stripped(value: Json): Json {
  return sortedKeys(isObject(value) ? withoutProse(value) : value);
}

/**
 * A sub-key this list does not map field by field, as a sorted list, so nothing named is dropped.
 * An array keeps its items, a map becomes {key, value} items, and anything else is one item.
 */
function passthrough(value: Json): Json[] {
  const items: Json[] = Array.isArray(value) ? value.map(stripped) : isObject(value) ? Object.entries(value).map(([key, v]) => ({ key, value: stripped(v) })) : [value];
  return items.map(sortedKeys).toSorted((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
}

/** The sub-keys of `section` that are neither prose nor in `known`, each as a passthrough list. */
function extras(section: Json | undefined, known: readonly string[]): JsonObject {
  const own = asObject(section);
  const out: JsonObject = {};
  for (const key of Object.keys(own).toSorted(compare)) {
    if (!PROSE.has(key) && !known.includes(key)) out[key] = passthrough(own[key] ?? null);
  }
  return out;
}

/** An item of a passthrough list as an object: an object as it is, anything else as its value. */
function entryOf(item: Json): JsonObject {
  return isObject(item) ? item : { value: item };
}

function readJson(path: string): Json {
  return parseJson(readFileSync(path, "utf8"), path);
}

const MODULE_KEYS = ["reason", "paths", "schemas", "tags", "properties", "parameters", "responses"];

function openapiPart(added: OpenApiAdded | undefined, raw: Json | undefined): JsonObject {
  const paths: JsonObject[] = [];
  const operations: JsonObject[] = [];
  const schemas: JsonObject[] = [];
  const properties: JsonObject[] = [];
  const parameters: JsonObject[] = [];
  const responses: JsonObject[] = [];
  const tags: JsonObject[] = [];
  for (const [module, mod] of Object.entries(added?.modules ?? {})) {
    for (const p of mod.paths ?? []) {
      const ops: JsonObject = {};
      for (const method of METHODS) {
        const operationId = p.operations[method];
        if (operationId === undefined) continue;
        ops[method] = operationId;
        operations.push({ operationId, method, path: p.path, module });
      }
      paths.push({ path: p.path, module, operations: ops });
    }
    for (const name of mod.schemas ?? []) schemas.push({ name, module });
    for (const p of mod.properties ?? []) {
      properties.push({
        schema: p.schema,
        ...(p.at !== undefined ? { at: p.at } : {}),
        name: p.name,
        module,
        required: p.required,
        member: p.member,
        ...(p.required_after !== undefined ? { required_after: p.required_after } : {}),
      });
    }
    for (const p of mod.parameters ?? []) parameters.push({ operation: p.operation, in: p.in, name: p.name, module, required: p.required, after: p.after });
    for (const [operation, codes] of Object.entries(mod.responses ?? {})) for (const code of codes) responses.push({ operation, code, module });
    for (const t of mod.tags ?? []) tags.push({ name: t.name, module, after: t.after });
  }
  // A module key this list does not map: its items carry the module, under the key's own name.
  // A module key "operations" names added operations on v0.2.5 paths and joins the operations above.
  const more: Record<string, JsonObject[]> = {};
  for (const [module, mod] of Object.entries(asObject(asObject(raw).modules))) {
    for (const [key, list] of Object.entries(extras(mod, MODULE_KEYS))) {
      const target = key === "operations" ? operations : (more[key] ??= []);
      for (const item of asArray(list)) target.push({ ...entryOf(item), module });
    }
  }
  const sortedMore: JsonObject = {};
  for (const key of Object.keys(more).toSorted(compare)) sortedMore[key] = byKeys(more[key] ?? [], (o) => [text(o.module), JSON.stringify(o)]);
  return {
    ...extras(raw, ["modules_added", "modules"]),
    ...sortedMore,
    paths: byKeys(paths, (p) => [text(p.path)]),
    operations: byKeys(operations, (o) => [text(o.path), (METHODS as readonly string[]).indexOf(text(o.method)), JSON.stringify(o)]),
    schemas: byKeys(schemas, (o) => [text(o.name), text(o.module)]),
    properties: byKeys(properties, (o) => [text(o.schema), text(o.at), text(o.name)]),
    parameters: byKeys(parameters, (o) => [text(o.operation), text(o.in), text(o.name)]),
    responses: byKeys(responses, (o) => [text(o.operation), text(o.code)]),
    tags: byKeys(tags, (o) => [text(o.name)]),
    modules_added: (added?.modules_added ?? []).toSorted(compare),
  };
}

function mcpPart(doc: Json, label: string): JsonObject {
  const raw = asObject(doc).mcp_tools;
  const own = asObject(raw);
  // addedTools reads exactly tools and properties; the other sub-keys pass through.
  const added = raw === undefined ? undefined : addedTools({ mcp_tools: { tools: own.tools ?? [], properties: own.properties ?? {} } }, label);
  const tools = byKeys(added?.tools ?? [], (t) => [t.name]).map((t) => ({ name: t.name, after: t.after }));
  const properties: { tool: string; property: string }[] = [];
  for (const [tool, pointers] of Object.entries(added?.properties ?? {})) for (const property of pointers) properties.push({ tool, property });
  return { ...extras(raw, ["tools", "properties"]), tools, properties: byKeys(properties, (p) => [p.tool, p.property]) };
}

function cliPart(doc: Json): JsonObject {
  const raw = asObject(doc).cli;
  const added = raw === undefined ? { options: [], commands: [], rows: [] } : parseCliAdded(raw);
  return {
    ...extras(raw, ["options", "commands", "rows"]),
    commands: byKeys(added.commands, (c) => [c.command]).map((c) => ({
      command: c.command,
      ...(c.after !== undefined ? { after: c.after } : {}),
      ...(c.builtin !== undefined ? { builtin: c.builtin } : {}),
    })),
    options: byKeys(added.options, (o) => [o.command, o.option]).map((o) => ({ command: o.command, option: o.option })),
    rows: byKeys(added.rows, (r) => [r.id, r.after]).map((r) => ({ id: r.id, after: r.after, cases: r.cases.toSorted(compare), value: sortedKeys(r.value) })),
  };
}

/** The frames an entry names, in frame order: numbers as they are, objects with sorted keys. */
function frameList(frames: Json | undefined): Json[] {
  return asArray(frames)
    .map(sortedKeys)
    .toSorted((a, b) => frameNumber(a) - frameNumber(b));
}

/**
 * The key mcp_frames as one list. The tools/list entry comes first; its tools are under mcp.tools.
 * Then there is one entry per inserted element, with the scenarios and frames it applies to.
 * The element's name is its `key` member, or the string itself.
 * Any other sub-key adds its items with that sub-key as their kind.
 */
function framesPart(doc: Json): Json[] {
  const own = asObject(asObject(doc).mcp_frames);
  const out: JsonObject[] = [];
  if (isObject(own.tools_list)) {
    const tl = withoutProse(own.tools_list);
    out.push({ kind: "tools_list", ...sortedKeys(tl) as JsonObject, scenarios: sortedStrings(tl.scenarios), frames: frameList(tl.frames) });
  }
  for (const raw of asArray(own.insert)) {
    const entry = withoutProse(asObject(raw));
    const key = typeof entry.key === "string" ? entry.key : undefined;
    for (const item of asArray(entry.items)) {
      const value = asObject(item).value ?? null;
      const name = key === undefined ? value : asObject(value)[key];
      out.push({
        kind: "insert",
        array: entry.array ?? null,
        ...(key !== undefined ? { key } : {}),
        name: typeof name === "string" ? name : null,
        after: asObject(item).after ?? null,
        value: sortedKeys(value),
        scenarios: sortedStrings(entry.scenarios),
        frames: frameList(entry.frames),
      });
    }
  }
  for (const [kind, list] of Object.entries(extras(own, ["tools_list", "insert"]))) {
    for (const item of asArray(list)) out.push({ kind, ...entryOf(item) });
  }
  return byKeys(out, (e) => [text(e.kind), text(e.array), text(e.name), text(e.after)]);
}

/** The added migration's file under the search directory: the one with its crate when two share the name. */
function fileOf(m: GoldenMigration, found: FoundMigration[]): FoundMigration | undefined {
  const named = found.filter((f) => f.file === m.file);
  return named.find((f) => f.crate === m.crate) ?? named[0];
}

function migrationEntry(m: GoldenMigration): JsonObject {
  return {
    crate: m.crate,
    version: m.version,
    description: m.description,
    file: m.file,
    sha384: m.sha384,
    bytes: m.bytes,
    ...(m.no_tx !== undefined ? { no_tx: m.no_tx } : {}),
    ...(m.migration_type !== undefined ? { migration_type: m.migration_type } : {}),
  };
}

interface TableEntry {
  schema: string;
  table: string;
  migration: number;
  columns: string[];
  indexes: string[];
}

/**
 * Tables, columns and indexes of the added migrations, in version order.
 * A column added to a table an earlier added migration made joins that table's columns.
 * A column added to any other table, which v0.2.5 already has, is listed under `columns`.
 */
function schemaPart(added: GoldenMigration[], dir: string): JsonObject {
  const { found } = scanMigrations(dir);
  const tables = new Map<string, TableEntry>();
  const columns: JsonObject[] = [];
  const indexes: JsonObject[] = [];
  const missing: string[] = [];
  const unparsed: JsonObject[] = [];
  for (const m of byKeys(added, (x) => [x.version, x.crate])) {
    const file = fileOf(m, found);
    if (file === undefined) {
      missing.push(m.file);
      continue;
    }
    const sql = parseMigrationSql(readFileSync(join(dir, file.path), "utf8"));
    for (const t of sql.tables) tables.set(tableKey(t.schema, t.table), { ...t, migration: m.version, indexes: [] });
    for (const c of sql.columns) {
      const made = tables.get(tableKey(c.schema, c.table));
      if (made !== undefined) made.columns.push(c.column);
      else columns.push({ ...c, migration: m.version });
    }
    for (const i of sql.indexes) {
      tables.get(tableKey(i.schema, i.table))?.indexes.push(i.index);
      indexes.push({ ...i, migration: m.version });
    }
    for (const statement of sql.unparsed) unparsed.push({ migration: m.version, file: m.file, statement });
  }
  return {
    tables: byKeys([...tables.values()], (t) => [t.schema, t.table]).map((t) => ({ schema: t.schema, table: t.table, migration: t.migration, columns: t.columns, indexes: t.indexes.toSorted(compare) })),
    columns: byKeys(columns, (c) => [text(c.schema), text(c.table), text(c.column)]),
    indexes: byKeys(indexes, (i) => [text(i.schema), text(i.table), text(i.index)]),
    missing_files: missing.toSorted(compare),
    unparsed_statements: unparsed,
  };
}

/** The document --list-additions prints. Fails with an Error when a golden file is unreadable. */
export function listAdditions(options: ListOptions): Listing {
  const addedPath = join(options.golden, ADDED_FILE);
  const addedDoc = existsSync(addedPath) ? readJson(addedPath) : {};
  const migrationsPath = join(options.golden, MIGRATIONS_ADDED_FILE);
  const migrations = existsSync(migrationsPath) ? goldenMigrations(readJson(migrationsPath)) : [];
  const schema = schemaPart(migrations, options.migrations);
  const own: JsonObject = {
    format: LIST_FORMAT,
    source: SOURCE,
    openapi: openapiPart(loadOpenApiAdded(options.golden), asObject(addedDoc).openapi),
    mcp: mcpPart(addedDoc, addedPath),
    cli: cliPart(addedDoc),
    mcp_frames: framesPart(addedDoc),
    migrations: byKeys(migrations, (m) => [m.version, m.crate]).map(migrationEntry),
    ...schema,
  };
  // A top-level key of the added file this list does not map keeps its name, or gets added_ before it.
  const doc: JsonObject = { ...own };
  for (const [key, list] of Object.entries(extras(addedDoc, ["openapi", "mcp_tools", "mcp_frames", "cli"]))) {
    doc[Object.hasOwn(own, key) ? `added_${key}` : key] = list;
  }
  return { doc, ok: asArray(schema.missing_files).length === 0 && asArray(schema.unparsed_statements).length === 0 };
}

/** The document as text: two-space JSON and a final newline. */
export function renderListing(doc: JsonObject): string {
  return `${JSON.stringify(doc, null, 2)}\n`;
}
