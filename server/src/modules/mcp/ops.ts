//! Operations read from an `OpenAPI` document as plain JSON, for the MCP tools and the `omzero` commands.
//! Its only import is core's dependency-free base64 helper: the CLI loads this file on its own and starts fast.

import { Base64Error, decodeBase64 } from "../../core/base64.ts";

/** The property of a tool's input that carries the JSON request body. */
export const BODY = "body";
/** The property of a tool's input that carries the files of a `multipart/form-data` body. */
export const FILES = "files";
/** Most bytes the base64 `files` of one call may hold once decoded. */
export const MAX_FILES_BYTES = 25 << 20;

const METHODS = ["get", "post", "put", "patch", "delete"] as const;
/** Most JSON nodes one resolved schema may hold. */
const MAX_NODES = 10_000;

export type Location = "Path" | "Query";

export type Required = "Yes" | "No";

export interface Param {
  name: string;
  location: Location;
  required: Required;
  description: string | null;
  /** JSON Schema with every `$ref` resolved. */
  schema: unknown;
}

export interface RequestBody {
  required: Required;
  /** JSON Schema with every `$ref` resolved. */
  schema: unknown;
}

/** A `multipart/form-data` request body. */
export interface Form {
  required: Required;
  /** Fields sent as files, such as `file`. */
  files: string[];
  /** The other fields, sent as text, with their JSON Schema. */
  fields: [string, unknown][];
}

/** One part of a `multipart/form-data` body. */
export class Part {
  constructor(
    public name: string,
    /** The file name; `null` for a text field. */
    public filename: string | null,
    public contentType: string | null,
    public data: Uint8Array,
  ) {}

  static text(name: string, value: string): Part {
    return new Part(name, null, null, new TextEncoder().encode(value));
  }

  /** A file part; without a content type it is guessed from the file name. */
  static file(name: string, filename: string, contentType: string | null, data: Uint8Array): Part {
    return new Part(name, filename, contentType ?? guessType(filename), data);
  }
}

/** A request body. */
export type Payload = { kind: "Json"; value: unknown } | { kind: "Form"; parts: Part[] };

/**
 * What an operation does to the server.
 * The method decides, unless the operation says otherwise with `x-omz-destructive: true`
 * or `x-omz-read-only: true` (a `POST` that only reads, such as a search or a preflight check).
 * - `ReadOnly`: changes nothing: `GET`, or marked `x-omz-read-only`.
 * - `Destructive`: deletes or replaces something: `DELETE`, or marked `x-omz-destructive`.
 * - `Idempotent`: sets a value; sending it twice is the same as once: `PUT`.
 * - `Write`: anything else, such as a `POST` that creates.
 */
export type Effect = "ReadOnly" | "Destructive" | "Idempotent" | "Write";

/** Extension that marks an operation `Destructive` whatever its method. */
export const DESTRUCTIVE_EXTENSION = "x-omz-destructive";
/** Extension that marks an operation `ReadOnly` whatever its method. */
export const READ_ONLY_EXTENSION = "x-omz-read-only";

function effect(method: string, op: unknown): Effect {
  const marked = (key: string) => field(op, key) === true;
  if (marked(DESTRUCTIVE_EXTENSION)) {
    return "Destructive";
  } else if (marked(READ_ONLY_EXTENSION) || method === "get") {
    return "ReadOnly";
  } else if (method === "delete") {
    return "Destructive";
  } else if (method === "put") {
    return "Idempotent";
  }
  return "Write";
}

/** An operation filled with arguments, ready to send. */
export interface ApiRequest {
  method: string;
  /** Path with the path parameters filled in and the query string appended. */
  uri: string;
  body: Payload | null;
}

/** What went wrong, with the fields of each case. */
export type OpsErrorDetail =
  | { kind: "Missing"; name: string }
  | { kind: "Unknown"; name: string }
  | { kind: "Invalid"; name: string; reason: string }
  | { kind: "TooLarge"; limit: number }
  | { kind: "Both" }
  | { kind: "NoBody"; op: string };

export class OpsError extends Error {
  constructor(readonly detail: OpsErrorDetail) {
    super(message(detail));
    this.name = "OpsError";
  }

  get kind(): OpsErrorDetail["kind"] {
    return this.detail.kind;
  }

  static missing(name: string): OpsError {
    return new OpsError({ kind: "Missing", name });
  }

  static unknown(name: string): OpsError {
    return new OpsError({ kind: "Unknown", name });
  }

  static invalid(name: string, reason: string): OpsError {
    return new OpsError({ kind: "Invalid", name, reason });
  }

  static tooLarge(limit: number): OpsError {
    return new OpsError({ kind: "TooLarge", limit });
  }

  static both(): OpsError {
    return new OpsError({ kind: "Both" });
  }

  static noBody(op: string): OpsError {
    return new OpsError({ kind: "NoBody", op });
  }
}

function message(detail: OpsErrorDetail): string {
  switch (detail.kind) {
    case "Missing":
      return `missing required argument \`${detail.name}\``;
    case "Unknown":
      return `unknown argument \`${detail.name}\``;
    case "Invalid":
      return `invalid \`${detail.name}\`: ${detail.reason}`;
    case "TooLarge":
      return `the files hold more than ${detail.limit} bytes`;
    case "Both":
      return "send either `body` or files and form fields, not both";
    case "NoBody":
      return `\`${detail.op}\` takes no request body; give its parameters as arguments of their own`;
  }
}

/** Every operation with an `operationId`, sorted by id. */
export function operations(spec: unknown): Operation[] {
  const paths = field(spec, "paths");
  if (!isObject(paths)) {
    return [];
  }
  const found: Operation[] = [];
  for (const path of sortedKeys(paths)) {
    const item = paths[path];
    for (const method of METHODS) {
      const op = field(item, method);
      if (op === undefined) {
        continue;
      }
      const built = operation(spec, path, method, item, op);
      if (built !== null) {
        found.push(built);
      }
    }
  }
  return found.toSorted((a, b) => compareKeys(a.id, b.id));
}

function operation(spec: unknown, path: string, method: string, item: unknown, op: unknown): Operation | null {
  const id = field(op, "operationId");
  if (typeof id !== "string") {
    return null;
  }
  const text = (key: string) => {
    const value = field(op, key);
    return typeof value === "string" ? value : "";
  };
  const shared = field(item, "parameters");
  const listed = field(op, "parameters");
  const params: Param[] = [];
  for (const raw of [...(Array.isArray(shared) ? shared : []), ...(Array.isArray(listed) ? listed : [])]) {
    const found = readParam(spec, resolve(spec, raw));
    if (found !== null) {
      params.push(found);
    }
  }
  const requestBody = field(op, "requestBody");
  return new Operation({
    id,
    method: method.toUpperCase(),
    path,
    summary: text("summary"),
    description: text("description"),
    params,
    body: requestBody === undefined ? null : readBody(spec, resolve(spec, requestBody)),
    form: requestBody === undefined ? null : readForm(spec, resolve(spec, requestBody)),
    effect: effect(method, op),
  });
}

function readParam(spec: unknown, raw: unknown): Param | null {
  const where = field(raw, "in");
  let location: Location;
  if (where === "path") {
    location = "Path";
  } else if (where === "query") {
    location = "Query";
  } else {
    return null;
  }
  const name = field(raw, "name");
  if (typeof name !== "string") {
    return null;
  }
  const given = field(raw, "required");
  const description = field(raw, "description");
  const schema = field(raw, "schema");
  return {
    name,
    location,
    required: required(given === undefined && location === "Path" ? true : given),
    description: typeof description === "string" ? description : null,
    schema: schema === undefined ? { type: "string" } : resolve(spec, schema),
  };
}

function readBody(spec: unknown, raw: unknown): RequestBody | null {
  const schema = field(field(field(raw, "content"), "application/json"), "schema");
  if (schema === undefined) {
    return null;
  }
  return { required: required(field(raw, "required")), schema: resolve(spec, schema) };
}

function readForm(spec: unknown, raw: unknown): Form | null {
  const found = field(field(field(raw, "content"), "multipart/form-data"), "schema");
  if (found === undefined) {
    return null;
  }
  const schema = resolve(spec, found);
  const result: Form = { required: required(field(raw, "required")), files: [], fields: [] };
  const properties = field(schema, "properties");
  if (isObject(properties)) {
    for (const name of sortedKeys(properties)) {
      const property = properties[name];
      const items = field(property, "items");
      if (isBinary(property) || (items !== undefined && isBinary(items))) {
        result.files.push(name);
      } else {
        result.fields.push([name, copy(property)]);
      }
    }
  }
  return result;
}

function isBinary(schema: unknown): boolean {
  return field(schema, "format") === "binary" || field(schema, "contentMediaType") !== undefined;
}

function required(value: unknown): Required {
  return value === true ? "Yes" : "No";
}

/**
 * Copies `value` with every local `$ref` replaced by its target.
 * A reference already being expanded on the way down, as in a recursive schema, becomes `{}`,
 * and so does everything past a fixed number of copied nodes.
 */
export function resolve(spec: unknown, value: unknown): unknown {
  const budget = { left: MAX_NODES };
  return expand(spec, value, [], budget);
}

function expand(spec: unknown, value: unknown, path: string[], budget: { left: number }): unknown {
  if (budget.left === 0) {
    return {};
  }
  budget.left -= 1;
  if (isObject(value)) {
    const target = field(value, "$ref");
    if (typeof target === "string") {
      const found = pointer(spec, target.replace(/^#+/, ""));
      if (found !== undefined && !path.includes(target)) {
        path.push(target);
        const expanded = expand(spec, found, path, budget);
        path.pop();
        return expanded;
      }
      return {};
    }
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys(value)) {
      define(out, key, expand(spec, value[key], path, budget));
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => expand(spec, item, path, budget));
  }
  return value;
}

/** `serde_json::Value::pointer`: an RFC 6901 JSON pointer. */
function pointer(value: unknown, target: string): unknown {
  if (target === "") {
    return value;
  }
  if (!target.startsWith("/")) {
    return undefined;
  }
  let found = value;
  for (const raw of target.split("/").slice(1)) {
    const token = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (isObject(found)) {
      found = Object.hasOwn(found, token) ? found[token] : undefined;
    } else if (Array.isArray(found)) {
      const index = /^(0|[1-9][0-9]*)$/.test(token) ? Number(token) : Number.NaN;
      found = Number.isSafeInteger(index) && index < found.length ? found[index] : undefined;
    } else {
      return undefined;
    }
    if (found === undefined) {
      return undefined;
    }
  }
  return found;
}

/** One API operation. */
export class Operation {
  /** `<module>.<verb>`, e.g. `people.list`. */
  id: string;
  /** Upper case, e.g. `GET`. */
  method: string;
  /** Path template, e.g. `/api/v1/people/{id}`. */
  path: string;
  summary: string;
  description: string;
  params: Param[];
  /** The JSON request body. */
  body: RequestBody | null;
  /** The `multipart/form-data` request body, which an operation may take instead of JSON. */
  form: Form | null;
  /** What calling it does, which MCP clients see as tool annotations. */
  effect: Effect;

  constructor(fields: {
    id: string;
    method: string;
    path: string;
    summary: string;
    description: string;
    params: Param[];
    body: RequestBody | null;
    form: Form | null;
    effect: Effect;
  }) {
    this.id = fields.id;
    this.method = fields.method;
    this.path = fields.path;
    this.summary = fields.summary;
    this.description = fields.description;
    this.params = fields.params;
    this.body = fields.body;
    this.form = fields.form;
    this.effect = fields.effect;
  }

  /** The MCP tool name: the operation id with `.` turned into `_`. */
  toolName(): string {
    return this.id.replaceAll(".", "_");
  }

  /** Summary and description, as one text. */
  about(): string {
    if (this.summary === "") {
      return this.description;
    } else if (this.description === "") {
      return this.summary;
    }
    return `${this.summary}\n\n${this.description}`;
  }

  /**
   * A JSON Schema object: one property per path and query parameter, plus `body` for the JSON body,
   * or `files` and one property per text field for a `multipart/form-data` body. Keys are sorted, as
   * serde_json writes them.
   */
  inputSchema(): Record<string, unknown> {
    const properties = new Map<string, unknown>();
    const needed: string[] = [];
    for (const param of this.params) {
      const schema = copy(param.schema);
      if (param.description !== null && isObject(schema) && !Object.hasOwn(schema, "description")) {
        define(schema, "description", param.description);
      }
      properties.set(param.name, schema);
      if (param.required === "Yes") {
        needed.push(param.name);
      }
    }
    if (this.body !== null) {
      properties.set(BODY, copy(this.body.schema));
      if (this.body.required === "Yes" && this.form === null) {
        needed.push(BODY);
      }
    }
    if (this.form !== null) {
      for (const [name, schema] of this.form.fields) {
        if (!properties.has(name)) {
          properties.set(name, copy(schema));
        }
      }
      properties.set(FILES, filesSchema(this.form.files));
      if (this.form.required === "Yes" && this.body === null) {
        needed.push(FILES);
      }
    }
    const schema: Record<string, unknown> = { properties: sortedCopy(Object.fromEntries(properties)) };
    if (needed.length > 0) {
      schema.required = needed;
    }
    schema.type = "object";
    return schema;
  }

  /** The form's text fields that are not also parameters. */
  private textFields(): string[] {
    if (this.form === null) {
      return [];
    }
    return this.form.fields
      .map(([name]) => name)
      .filter((name) => this.params.every((p) => p.name !== name));
  }

  /**
   * Fills the path template and the query string from `args`. `body` becomes a JSON body;
   * `files`, the base64 `files` and the form's text fields become a `multipart/form-data` body.
   * Throws an [`OpsError`].
   */
  request(args: Record<string, unknown>, files: Part[] = []): ApiRequest {
    const known = new Set(this.params.map((p) => p.name));
    const given = own(args, BODY);
    if (this.body === null && given !== undefined && !empty(given)) {
      throw OpsError.noBody(this.id);
    }
    known.add(BODY);
    if (this.form !== null) {
      known.add(FILES);
      for (const name of this.textFields()) {
        known.add(name);
      }
    }
    const stranger = sortedKeys(args).find((name) => !known.has(name));
    if (stranger !== undefined) {
      throw OpsError.unknown(stranger);
    }
    let path = this.path;
    const query: string[] = [];
    for (const param of this.params) {
      const value = own(args, param.name);
      if (value == null) {
        if (param.required === "Yes") {
          throw OpsError.missing(param.name);
        }
        continue;
      }
      const text = encode(plain(value));
      if (param.location === "Path") {
        path = path.replaceAll(`{${param.name}}`, () => text);
      } else {
        query.push(`${encode(param.name)}=${text}`);
      }
    }
    const payload = this.payload(args, files);
    if (query.length > 0) {
      path = `${path}?${query.join("&")}`;
    }
    return { method: this.method, uri: path, body: payload };
  }

  private payload(args: Record<string, unknown>, passed: Part[]): Payload | null {
    const present = (name: string) => {
      const value = own(args, name);
      return value == null ? undefined : value;
    };
    const files = [...passed];
    const encoded = present(FILES);
    if (encoded !== undefined) {
      files.push(...decodeFiles(encoded));
    }
    const parts: Part[] = [];
    for (const name of this.textFields()) {
      const value = present(name);
      if (value !== undefined) {
        parts.push(Part.text(name, plain(value)));
      }
    }
    parts.push(...files);
    const given = present(BODY);
    const json = given !== undefined && this.body !== null ? copy(given) : undefined;
    if (this.form === null && parts.length > 0) {
      throw OpsError.unknown(FILES);
    }
    if (this.form !== null && json !== undefined && parts.length > 0) {
      throw OpsError.both();
    }
    if (this.form !== null && json === undefined && (parts.length > 0 || this.body === null)) {
      if (parts.length === 0) {
        if (this.form.required === "Yes") {
          throw OpsError.missing(FILES);
        }
        return null;
      }
      return { kind: "Form", parts };
    }
    if (json === undefined && this.body?.required === "Yes") {
      throw OpsError.missing(BODY);
    }
    return json === undefined ? null : { kind: "Json", value: json };
  }
}

/** `null` or `{}`: a `body` an operation without one may still be given. */
function empty(value: unknown): boolean {
  return value === null || (isObject(value) && Object.keys(value).length === 0);
}

/** The JSON Schema of `files`, naming the fields an operation expects files in. */
export function filesSchema(fields: string[]): Record<string, unknown> {
  const expected = fields.length === 0 ? "" : ` Fields: ${fields.join(", ")}.`;
  return {
    description: `Files sent as multipart/form-data, at most ${MAX_FILES_BYTES >> 20} MiB in all.${expected}`,
    items: {
      properties: {
        content_base64: { description: "File content, base64", type: "string" },
        content_type: { description: "Guessed from the file name when left out", type: "string" },
        field: { description: "Form field name", type: "string" },
        filename: { type: "string" },
      },
      required: ["field", "filename", "content_base64"],
      type: "object",
    },
    type: "array",
  };
}

function invalid(reason: string): OpsError {
  return OpsError.invalid(FILES, reason);
}

/** The parts of a `files` argument, at most `MAX_FILES_BYTES` decoded. Throws an [`OpsError`]. */
export function decodeFiles(value: unknown): Part[] {
  if (!Array.isArray(value)) {
    throw invalid("must be an array");
  }
  let total = 0;
  const parts: Part[] = [];
  for (const item of value as unknown[]) {
    const text = (key: string) => {
      const found = field(item, key);
      return typeof found === "string" ? found : null;
    };
    const name = text("field");
    const filename = text("filename");
    const content = text("content_base64");
    if (name === null || filename === null || content === null) {
      throw invalid("each file needs field, filename and content_base64");
    }
    let decoded: Uint8Array;
    try {
      decoded = decodeBase64(content);
    } catch (error) {
      if (error instanceof Base64Error) throw invalid(`${filename} is not base64: ${error.message}`);
      throw error;
    }
    total += decoded.length;
    if (total > MAX_FILES_BYTES) {
      throw OpsError.tooLarge(MAX_FILES_BYTES);
    }
    parts.push(Part.file(name, filename, text("content_type"), decoded));
  }
  return parts;
}

/** A content type for `filename` from its extension. */
export function guessType(filename: string): string {
  const dot = filename.lastIndexOf(".");
  const extension = dot < 0 ? "" : asciiLowercase(filename.slice(dot + 1));
  switch (extension) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "pdf":
      return "application/pdf";
    case "txt":
    case "md":
      return "text/plain";
    case "zip":
      return "application/zip";
    case "gz":
    case "tgz":
      return "application/gzip";
    default:
      return "application/octet-stream";
  }
}

/** The `Content-Type` with its boundary and the body of a `multipart/form-data` request. */
export function multipart(parts: Part[]): [string, Uint8Array] {
  const encoder = new TextEncoder();
  let boundary = "";
  for (let n = 0; n < 1024; n += 1) {
    const candidate = `omz-form-${n}`;
    const bytes = encoder.encode(candidate);
    if (parts.every((p) => !contains(p.data, bytes))) {
      boundary = candidate;
      break;
    }
  }
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    const filename = part.filename === null ? "" : `; filename="${quoted(part.filename)}"`;
    const kind = part.contentType === null ? "" : `\r\nContent-Type: ${quoted(part.contentType)}`;
    const head = `--${boundary}\r\nContent-Disposition: form-data; name="${quoted(part.name)}"${filename}${kind}\r\n\r\n`;
    chunks.push(encoder.encode(head), part.data, encoder.encode("\r\n"));
  }
  chunks.push(encoder.encode(`--${boundary}--\r\n`));
  const body = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return [`multipart/form-data; boundary=${boundary}`, body];
}

/** Whether `needle` occurs in `data`, as `data.windows(needle.len()).any(..)`. */
function contains(data: Uint8Array, needle: Uint8Array): boolean {
  const first = needle[0];
  if (first === undefined || data.length < needle.length) {
    return false;
  }
  for (let at = data.indexOf(first); at >= 0 && at + needle.length <= data.length; at = data.indexOf(first, at + 1)) {
    let i = 1;
    while (i < needle.length && data[at + i] === needle[i]) {
      i += 1;
    }
    if (i === needle.length) {
      return true;
    }
  }
  return false;
}

/** `text` safe inside a quoted header parameter. */
function quoted(text: string): string {
  return text.replaceAll('"', "%22").replaceAll(/[\r\n]/g, " ");
}

/** A string as itself; anything else as serde_json writes it. */
function plain(value: unknown): string {
  return typeof value === "string" ? value : jsonText(value);
}

/** Percent-encodes everything but RFC 3986 unreserved characters. */
function encode(text: string): string {
  let out = "";
  for (const byte of new TextEncoder().encode(text)) {
    const unreserved =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f ||
      byte === 0x7e;
    out += unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

// --- base64, as the `base64` crate's `STANDARD` engine decodes it: padding required, no trailing bits ---

// --- JSON helpers, as serde_json's `Value` (a `BTreeMap` without `preserve_order`) behaves ---

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !isLeaf(value);
}

/** A value that writes its own JSON, such as a Rust `f64` marker or a `JSON.rawJSON` number: never walked. */
function isLeaf(value: object): boolean {
  return JSON.isRawJSON(value) || typeof (value as { toJSON?: unknown }).toJSON === "function";
}

/** A deep copy that keeps leaves as they are (`structuredClone` would turn them into plain objects). */
function copy<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => copy(item)) as T;
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      define(out, key, copy(value[key]));
    }
    return out as T;
  }
  return value;
}

/** `Value::get`: an object's own field, or nothing. */
function field(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

function own(args: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(args, key) ? args[key] : undefined;
}

/** Sets a key without ever touching the prototype, even for `__proto__`. */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Orders keys by code point, the byte order of their UTF-8 that a `BTreeMap<String, _>` uses. */
function compareKeys(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) {
      return rank(x) - rank(y);
    }
  }
  return a.length - b.length;
}

/** Surrogates encode code points above U+FFFF, so they rank above U+E000 to U+FFFF. */
function rank(unit: number): number {
  if (unit < 0xd800) {
    return unit;
  }
  return unit < 0xe000 ? unit + 0x2000 : unit - 0x800;
}

function sortedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .toSorted(compareKeys);
}

/** A deep copy with every object's keys sorted. */
function sortedCopy(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item: unknown) => sortedCopy(item));
  }
  if (isObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of sortedKeys(value)) {
      define(out, key, sortedCopy(value[key]));
    }
    return out;
  }
  return value;
}

/** Compact JSON with sorted keys, as `serde_json::Value`'s `Display`. */
function jsonText(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item: unknown) => (item === undefined ? "null" : jsonText(item))).join(",")}]`;
  }
  if (isObject(value)) {
    return `{${sortedKeys(value)
      .map((key) => `${JSON.stringify(key)}:${jsonText(value[key])}`)
      .join(",")}}`;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value) ?? "null";
  }
  return "null";
}

function asciiLowercase(text: string): string {
  return text.replaceAll(/[A-Z]/g, (letter) => letter.toLowerCase());
}
