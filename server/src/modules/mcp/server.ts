//! The MCP server at `/mcp` provides a tool catalog, tool calls and the streamable HTTP transport.
//!
//! The transport matches rmcp 3.13 with `with_json_response(true)` and `with_legacy_session_mode(false)`.
//! The rmcp service also had `disable_allowed_hosts()` enabled.
//!
//! Requests are stateless. Each POST carries one JSON-RPC message. Checks run in the same order as rmcp.
//!
//! Status codes, headers and text match rmcp. The MCP SDK transport differs on the wire.
//! It changes status codes, error text, fields and its protocol version list.

import { isTokenValid, parse as parseContentType } from "content-type";
import type { Hono } from "hono";

import {
  type AppState,
  Base64Error,
  decodeBase64,
  F64,
  headerStr,
  type OmzEnv,
  openapi as oas,
  untypedBody,
  VERSION,
} from "../../core/index.ts";
import { JsonError, parseJson, parseJsonBytes } from "../../core/json.ts";
import { type Described, describe } from "./merge.ts";
import {
  type ApiRequest,
  decodeFiles,
  FILES,
  filesSchema,
  formData,
  type Operation,
  operations,
  OpsError,
  Part,
  type Payload,
} from "./ops.ts";

/// Most bytes of an API answer a tool call reads.
export const MAX_RESPONSE = 33_554_432;

/// Most bytes of one JSON-RPC message (rmcp's default).
export const MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;

/// The `serverInfo` name.
export const SERVER_NAME = "omegastar-zero";

export const INSTRUCTIONS =
  "Every tool runs one Omegastar Zero API operation as you, with your own permissions. " +
  "Path and query parameters are top-level arguments and a JSON request body goes in `body`. Uploads take " +
  "`files` [{field, filename, content_base64, content_type?}] plus their text fields as arguments. Lists answer " +
  "{items, next_cursor}; pass next_cursor back as `cursor` for the next page. Call list_modules to see what is " +
  "enabled, and api_request for any path no tool covers.";

/// Every protocol version rmcp knows, oldest first.
export const KNOWN_VERSIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"] as const;

/// The first version without the `initialize` handshake, with per-request `_meta` and standard headers.
const V_2026_07_28 = "2026-07-28";
/// The version a stateless request without a version header is served as.
const V_2025_03_26 = "2025-03-26";
/// The newest version that still has `initialize`: what a client asking for another one gets.
const LATEST_WITH_INITIALIZE = "2025-11-25";

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";

const JSON_MIME = "application/json";
const SSE_MIME = "text/event-stream";

// Catalog

/// The MCP hints of a tool.
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
}

/// One tool as `tools/list` serves it.
export interface Tool {
  name: string;
  description: string;
  /// A JSON object; written as serde_json writes a `Value` (keys sorted).
  inputSchema: Record<string, unknown>;
  annotations?: ToolAnnotations;
}

/// The tools of one version of the merged API description.
export interface Catalog {
  hash: number | bigint;
  ops: Operation[];
  tools: Tool[];
  /// The `tools` array as rmcp writes it.
  toolsText: string;
  /// The first operation of each tool name, as a search of `ops` finds it.
  byName: Map<string, Operation>;
}

/// The last catalog built, shared by every request to one `/mcp` route.
export class Cache {
  catalog: Catalog | null = null;
  /// The description `catalog` was last checked against.
  source: Described | null = null;
}

/// An unchanged API description reuses the cached catalog.
/// A changed description triggers a rebuild.
export function refresh(cache: Cache, spec: unknown): Catalog {
  return refreshText(cache, oas.serializeValue(spec), () => spec);
}

/// Uses `text` as the catalog cache key. The text must change whenever the API description changes.
/// `spec` returns the JSON description when a catalog rebuild is needed.
function refreshText(cache: Cache, text: string, spec: () => unknown): Catalog {
  const hash = Bun.hash(text);
  const cached = cache.catalog;
  if (cached !== null && cached.hash === hash) {
    return cached;
  }
  const ops = operations(spec());
  const tools = fixedTools();
  for (const op of ops) {
    const name = op.toolName();
    if (tools.every((t) => t.name !== name)) {
      tools.push(opTool(op));
    }
  }
  const byName = new Map<string, Operation>();
  for (const op of ops) {
    const name = op.toolName();
    if (!byName.has(name)) byName.set(name, op);
  }
  const catalog: Catalog = { hash, ops, tools, toolsText: `[${tools.map(toolText).join(",")}]`, byName };
  cache.catalog = catalog;
  return catalog;
}

/// `whoami`, `list_modules` and `api_request`, which every catalog starts with.
export function fixedTools(): Tool[] {
  const apiRequest = {
    type: "object",
    properties: {
      method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
      path: {
        type: "string",
        description: "Path from the server root, with the query string, e.g. /api/v1/people?search=ann",
      },
      body: { description: "JSON request body; with `files`, an object whose entries are sent as text fields" },
      files: filesSchema([]),
    },
    required: ["method", "path"],
  };
  return [
    readOnly({
      name: "whoami",
      description: "Who you are: your account, roles and permissions. Calls GET /api/me.",
      inputSchema: emptySchema(),
    }),
    readOnly({
      name: "list_modules",
      description: "List the server's modules with whether each is enabled. Calls GET /api/modules.",
      inputSchema: emptySchema(),
    }),
    {
      name: "api_request",
      description:
        "Send any request to the Omegastar Zero API as you and get its JSON answer. Use it for paths no other tool covers.",
      inputSchema: apiRequest,
    },
  ];
}

function emptySchema(): Record<string, unknown> {
  return { type: "object", properties: {} };
}

function readOnly(tool: Tool): Tool {
  return { ...tool, annotations: { readOnlyHint: true } };
}

/// The tool of one operation: its summary and description, then the method and path.
export function opTool(op: Operation): Tool {
  const about = op.about();
  const description = about === "" ? `${op.method} ${op.path}` : `${about}\n\n${op.method} ${op.path}`;
  return { name: op.toolName(), description, inputSchema: op.inputSchema(), annotations: annotations(op) };
}

/// The MCP hints of an operation. A write leaves `destructiveHint` unset, which clients read as "may be destructive".
export function annotations(op: Operation): ToolAnnotations {
  switch (op.effect) {
    case "ReadOnly":
      return { readOnlyHint: true };
    case "Destructive":
      return { readOnlyHint: false, destructiveHint: true, idempotentHint: op.method === "DELETE" };
    case "Idempotent":
      return { readOnlyHint: false, idempotentHint: true };
    case "Write":
      return { readOnlyHint: false };
  }
}

/// A tool as rmcp's `Tool` serializes: `name`, `description`, `inputSchema`, then `annotations` when set
/// (no `title`, `outputSchema`, `icons` or `_meta`).
export function toolText(tool: Tool): string {
  let text = `{"name":${JSON.stringify(tool.name)},"description":${JSON.stringify(tool.description)}`;
  text += `,"inputSchema":${oas.serializeValue(tool.inputSchema)}`;
  if (tool.annotations !== undefined) {
    const hints = tool.annotations;
    const fields: string[] = [];
    if (hints.readOnlyHint !== undefined) fields.push(`"readOnlyHint":${hints.readOnlyHint}`);
    if (hints.destructiveHint !== undefined) fields.push(`"destructiveHint":${hints.destructiveHint}`);
    if (hints.idempotentHint !== undefined) fields.push(`"idempotentHint":${hints.idempotentHint}`);
    text += `,"annotations":{${fields.join(",")}}`;
  }
  return `${text}}`;
}

// Tool calls

/// What a tool call sends, or why it cannot.
export type Call = { kind: "Fixed"; request: ApiRequest } | { kind: "Invalid"; message: string };

/// The call of a fixed tool, or `null` when `name` is not one.
export function fixedCall(name: string, args: Record<string, unknown>): Call | null {
  switch (name) {
    case "whoami":
      return getCall("/api/me");
    case "list_modules":
      return getCall("/api/modules");
    case "api_request":
      return rawRequest(args);
    default:
      return null;
  }
}

function getCall(uri: string): Call {
  return { kind: "Fixed", request: { method: "GET", uri, body: null } };
}

/// `api_request`: any method and path, with a JSON body or files.
export function rawRequest(args: Record<string, unknown>): Call {
  const text = (key: string) => {
    const value = own(args, key);
    return typeof value === "string" ? value : null;
  };
  const method = text("method");
  const path = text("path");
  if (method === null || path === null) {
    return { kind: "Invalid", message: "`method` and `path` are required" };
  }
  if (!path.startsWith("/")) {
    return { kind: "Invalid", message: "`path` must start with /" };
  }
  try {
    // `to_ascii_uppercase`: only a-z change, so a non-ASCII letter still fails the token check in `send`.
    const upper = method.replace(/[a-z]+/g, (letters) => letters.toUpperCase());
    return { kind: "Fixed", request: { method: upper, uri: path, body: rawBody(args) } };
  } catch (error) {
    if (error instanceof OpsError) {
      return { kind: "Invalid", message: error.message };
    }
    throw error;
  }
}

/// `body` as JSON, or with `files` a form of those files and the entries of `body` as text fields.
/// Throws an [`OpsError`].
export function rawBody(args: Record<string, unknown>): Payload | null {
  const given = own(args, "body");
  const body = given === null ? undefined : given;
  const files = own(args, FILES);
  if (files === undefined || files === null) {
    return body === undefined ? null : { kind: "Json", value: body };
  }
  const parts: Part[] = [];
  if (body !== undefined) {
    if (!isObject(body)) {
      throw OpsError.invalid("body", "must be an object of text fields when `files` is given");
    }
    for (const name of Object.keys(body).toSorted(oas.compareKeys)) {
      const value = body[name];
      parts.push(Part.text(name, typeof value === "string" ? value : oas.serializeValue(value)));
    }
  }
  parts.push(...decodeFiles(files));
  return { kind: "Form", parts };
}

/// An rmcp `CallToolResult` has one text block, optional structured content for objects, and an error flag.
export interface ToolResult {
  text: string;
  /// `structuredContent`; `undefined` leaves the field out.
  structured: Record<string, unknown> | undefined;
  isError: boolean;
}

/// A 2xx answer: an object is structured content too.
export function success(value: unknown): ToolResult {
  return { text: oas.serializeValue(value), structured: isObject(value) ? value : undefined, isError: false };
}

/// The API's error as a tool error whose text names the code and the hint.
export function apiError(status: number, value: unknown): ToolResult {
  const error = isObject(value) ? own(value, "error") : undefined;
  const field = (key: string) => {
    const found = isObject(error) ? own(error, key) : undefined;
    return typeof found === "string" ? found : null;
  };
  const code = field("code");
  const message = field("message");
  let text: string;
  if (code !== null && message !== null) {
    const hint = field("hint");
    text = `${status} ${code}: ${message}${hint === null ? "" : `\nHint: ${hint}`}`;
  } else {
    text = `${status} ${oas.serializeValue(value)}`;
  }
  return { text, structured: isObject(value) ? value : undefined, isError: true };
}

/// A tool error with only a message.
export function errorText(message: string): ToolResult {
  return { text: message, structured: undefined, isError: true };
}

/// A `CallToolResult` as rmcp writes it; `complete` adds the `resultType` that peers on 2026-07-28 get.
export function toolResultText(result: ToolResult, complete: boolean): string {
  let text = complete ? `{"resultType":"complete",` : "{";
  text += `"content":[{"type":"text","text":${JSON.stringify(result.text)}}]`;
  if (result.structured !== undefined) {
    text += `,"structuredContent":${oas.serializeValue(result.structured)}`;
  }
  return `${text},"isError":${result.isError}}`;
}

/// The answer of one in-process API call: its status and its body as a JSON value.
export type Sent = { status: number; value: unknown } | { error: string };

/// Sends `request` to `api` as the caller, forwarding only `Authorization` and `Cookie`.
/// Returns status and the body as serde_json reads it: `null` when empty, the parsed value for JSON, or text otherwise.
/// Build failures and oversized answers return error text.
export async function send(api: Hono<OmzEnv>, headers: Headers | null, request: ApiRequest): Promise<Sent> {
  if (!isTokenValid(request.method)) {
    return { error: "invalid HTTP method" };
  }
  const uriError = checkUri(request.uri);
  if (uriError !== null) {
    return { error: uriError };
  }
  const hash = request.uri.indexOf("#");
  const target = hash < 0 ? request.uri : request.uri.slice(0, hash);
  const outgoing = new Headers();
  for (const name of ["authorization", "cookie"]) {
    const value = headers?.get(name);
    if (value !== null && value !== undefined) {
      outgoing.set(name, value);
    }
  }
  let body: string | Uint8Array<ArrayBuffer> | FormData | null = null;
  if (request.body?.kind === "Json") {
    outgoing.set("content-type", JSON_MIME);
    body = oas.serializeValue(request.body.value);
  } else if (request.body?.kind === "Form") {
    // `new Request` adds the form's `multipart/form-data; boundary=…` Content-Type.
    body = formData(request.body.parts);
  }
  const url = `http://localhost${target}`;
  const built = new Request(url, { method: request.method, headers: outgoing, body });
  const response = await api.fetch(exact(built, request.method, url), { agentCall: true });
  const bytes = await readLimited(response.body, MAX_RESPONSE);
  if (bytes === null) {
    return { error: "length limit exceeded" };
  }
  return { status: response.status, value: answerValue(bytes) };
}

/// Preserves the given method and URL in `request`. Bun converts unknown methods to `GET`.
/// Bun also resolves `..` and `\` in paths, unlike the Rust router, which saw the request as sent.
function exact(request: Request, method: string, url: string): Request {
  if (request.method === method && request.url === url) {
    return request;
  }
  return new Proxy(request, {
    get(target, key) {
      if (key === "method") return method;
      if (key === "url") return url;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/// The whole body, or `null` when it holds more than `limit` bytes (leaving the loop cancels the stream).
async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (body === null) {
    return new Uint8Array();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/// An answer body as `serde_json::from_slice::<Value>`, falling back to the text (invalid UTF-8 replaced).
function answerValue(bytes: Uint8Array): unknown {
  if (bytes.length === 0) {
    return null;
  }
  try {
    return parseJsonBytes(bytes);
  } catch (error) {
    if (!(error instanceof JsonError)) throw error;
    return decodeUtf8(bytes);
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/// The accepted origin-form target follows `http::Uri`: path bytes use `PATH_MAP` up to `?`.
/// Query bytes use `QUERY_MAP` up to `#`; bytes after `#` are accepted. Non-ASCII keeps its UTF-8 bytes.
/// `URL` and `Request` percent-encode rejected characters, so they cannot validate the raw target.
const ORIGIN_FORM = /^[!"$-;=@-_a-~\u{80}-\u{10ffff}]*(?:\?[!$-;=?-~\u{80}-\u{10ffff}]*)?(?:#.*)?$/su;

/// Why `http::Uri` refuses `uri`, or `null`. Only origin-form targets (`/…`) reach here.
function checkUri(uri: string): string | null {
  if (Buffer.byteLength(uri) > 65_534) return "uri too long";
  return ORIGIN_FORM.test(uri) ? null : "invalid uri character";
}

// MCP handler

/// A JSON-RPC error answer, as rmcp's `ErrorData`.
export class RpcError {
  constructor(
    readonly code: number,
    readonly message: string,
    /// `data`; `undefined` leaves it out.
    readonly data?: unknown,
  ) {}
}

/// One `/mcp` endpoint: the server state, the API router the tools call through, and the catalog cache.
export class Mcp {
  constructor(
    readonly state: AppState,
    readonly api: Hono<OmzEnv>,
    readonly cache: Cache = new Cache(),
  ) {}

  /// The catalog for the API as it is now.
  /// The same shared description reuses the catalog without hashing its text again.
  async catalog(): Promise<Catalog> {
    const described = await describe(this.state);
    const cached = this.cache.catalog;
    if (cached !== null && this.cache.source === described) {
      return cached;
    }
    // `described.text` is the document serialized, so its value is the text parsed (`openApiValue` would serialize it again).
    const catalog = refreshText(this.cache, described.text, () => parseJson(described.text));
    this.cache.source = described;
    return catalog;
  }

  /// `tools/call`: a fixed tool, else an operation's tool; an unknown name is an invalid-params error.
  async callTool(params: Record<string, unknown>, headers: Headers | null): Promise<ToolResult | RpcError> {
    const name = params["name"] as string;
    const given = own(params, "arguments");
    const args = isObject(given) ? given : {};
    let call = fixedCall(name, args);
    if (call === null) {
      const catalog = await this.catalog();
      const op = catalog.byName.get(name);
      if (op === undefined) {
        return new RpcError(-32602, `unknown tool ${name}`);
      }
      try {
        call = { kind: "Fixed", request: op.request(args, []) };
      } catch (error) {
        if (!(error instanceof OpsError)) throw error;
        call = { kind: "Invalid", message: error.message };
      }
    }
    return call.kind === "Fixed" ? this.dispatch(headers, call.request) : errorText(call.message);
  }

  /// Runs `request` through the API as the caller.
  async dispatch(headers: Headers | null, request: ApiRequest): Promise<ToolResult> {
    const sent = await send(this.api, headers, request);
    if ("error" in sent) {
      return errorText(sent.error);
    }
    return sent.status >= 200 && sent.status <= 299 ? success(sent.value) : apiError(sent.status, sent.value);
  }

  /// The `/mcp` endpoint: rmcp's stateless streamable HTTP service answering JSON.
  async handle(request: Request): Promise<Response> {
    const host = hostError(request.headers);
    if (host !== null) {
      return host;
    }
    if (request.method !== "POST") {
      return plain(405, "Method Not Allowed", { allow: "POST" });
    }
    return this.post(request);
  }

  private async post(request: Request): Promise<Response> {
    const headers = request.headers;
    if (!acceptsJsonAndSse(headers)) {
      return plain(406, "Not Acceptable: Client must accept both application/json and text/event-stream");
    }
    if (!hasJsonContentType(headers)) {
      return plain(415, "Unsupported Media Type: Content-Type must be application/json");
    }
    const bytes = await readLimited(request.body, MAX_REQUEST_BODY_BYTES);
    if (bytes === null) {
      return plain(413, `Payload Too Large: request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes`);
    }
    let value: unknown;
    try {
      value = parseJsonBytes(bytes);
    } catch (error) {
      if (!(error instanceof JsonError)) throw error;
      return rpcResponse(400, errorMessage(undefined, new RpcError(-32700, `Parse error: ${error.message}`)));
    }
    const message = classify(value);
    if (message === null) {
      const id = isObject(value) ? requestId(own(value, "id")) : undefined;
      return rpcResponse(400, errorMessage(id, new RpcError(-32600, "Invalid request: unrecognized JSON-RPC message")));
    }
    const perRequest = message.kind === "request" && metaVersion(message.meta) !== undefined;
    const rejected =
      message.kind === "request" && message.typed === "initialize"
        ? headerMatchesInit(headers, message.params?.["protocolVersion"] as string, message.id)
        : protocolVersionHeader(headers, perRequest);
    const invalid = rejected ?? standardHeaders(headers, message) ?? requestMetaVersion(headers, message);
    if (invalid !== null) {
      return invalid;
    }
    switch (message.kind) {
      case "request": {
        const answer = await this.answer(message, headers);
        const text = answer instanceof RpcError ? errorMessage(message.id, answer) : resultMessage(message.id, answer);
        const negotiated = perRequest || message.typed === "server/discover";
        const malformed = missingKeys(message.meta).length > 0;
        const status = negotiated && answer instanceof RpcError ? errorStatus(answer.code, malformed) : 200;
        return rpcResponse(status, text);
      }
      case "notification":
        return new Response(null, { status: 202 });
      case "response":
        return rpcResponse(
          400,
          errorMessage(undefined, new RpcError(-32600, "stateless server does not accept JSON-RPC responses")),
        );
    }
  }

  /// The result text of one request, or its error, as rmcp's server handler answers it.
  private async answer(message: RpcRequest, headers: Headers): Promise<string | RpcError> {
    if (message.method === "tools/call" && message.typed === null) {
      return toolsCallParamsError(message.params);
    }
    const initialize = message.typed === "initialize";
    const peerVersion = initialize
      ? (message.params?.["protocolVersion"] as string)
      : (headerStr(headers, "mcp-protocol-version") ?? V_2025_03_26);
    const requested = metaVersion(message.meta);
    const version = requested ?? peerVersion;
    let requiresMeta = false;
    if (!initialize) {
      if (requested !== undefined && !(KNOWN_VERSIONS as readonly string[]).includes(requested)) {
        return new RpcError(-32022, "Unsupported protocol version", { requested, supported: KNOWN_VERSIONS });
      }
      requiresMeta = message.typed === "server/discover" || (requested !== undefined && requested >= V_2026_07_28);
      if (requiresMeta) {
        const missing = missingKeys(message.meta);
        if (missing.length > 0) {
          return new RpcError(-32602, `request _meta is missing or has malformed required fields: ${missing.join(", ")}`);
        }
      }
    }
    const legacy = !requiresMeta && version < V_2026_07_28;
    const current = version >= V_2026_07_28;
    switch (message.typed) {
      case "initialize":
        return initializeText(negotiate(peerVersion));
      case "server/discover":
        return discoverText();
      case "ping":
        return legacy ? "{}" : new RpcError(-32601, "ping");
      case "tools/list": {
        const catalog = await this.catalog();
        const hints = current ? `"resultType":"complete","ttlMs":0,"cacheScope":"private",` : "";
        return `{${hints}"tools":${catalog.toolsText}}`;
      }
      case "tools/call": {
        const result = await this.callTool(message.params ?? {}, headers);
        return result instanceof RpcError ? result : toolResultText(result, current);
      }
      default:
        return new RpcError(-32601, message.method);
    }
  }
}

/// If the client's version is known and includes `initialize`, the answer uses it.
/// Otherwise, the answer uses the newest version that still supports `initialize`.
export function negotiate(requested: string): string {
  if (requested < V_2026_07_28 && (KNOWN_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return LATEST_WITH_INITIALIZE;
}

function capabilitiesText(): string {
  return `{"tools":{"listChanged":true}}`;
}

function serverInfoText(): string {
  return `{"name":${JSON.stringify(SERVER_NAME)},"version":${JSON.stringify(VERSION)}}`;
}

/// rmcp's `InitializeResult` from `get_info`.
export function initializeText(protocolVersion: string): string {
  return (
    `{"protocolVersion":${JSON.stringify(protocolVersion)},"capabilities":${capabilitiesText()},` +
    `"serverInfo":${serverInfoText()},"instructions":${JSON.stringify(INSTRUCTIONS)}}`
  );
}

/// rmcp's `DiscoverResult` from `get_info`.
function discoverText(): string {
  return (
    `{"resultType":"complete","supportedVersions":${JSON.stringify(KNOWN_VERSIONS)},` +
    `"capabilities":${capabilitiesText()},"instructions":${JSON.stringify(INSTRUCTIONS)},` +
    `"ttlMs":0,"cacheScope":"private","_meta":{${JSON.stringify(META_SERVER_INFO)}:${serverInfoText()}}}`
  );
}

/// The `-32602` rmcp answers for a `tools/call` whose params do not read as `CallToolRequestParams`.
function toolsCallParamsError(params: Record<string, unknown> | null): RpcError {
  let detail: string | null;
  if (params === null) {
    detail = "missing params object for tools/call";
  } else {
    const nulled = ["arguments", "inputResponses", "requestState"].find((field) => own(params, field) === null);
    detail = nulled === undefined ? callParamsError(params) : `null value not allowed for field \`${nulled}\``;
  }
  return new RpcError(-32602, "invalid parameters for tools/call", detail === null ? undefined : { detail });
}

/// Why `params` do not read as `CallToolRequestParams` (the first bad field in key order), or `null` when they read.
function callParamsError(params: Record<string, unknown>): string | null {
  for (const key of Object.keys(params).toSorted(oas.compareKeys)) {
    const value = params[key];
    const expected =
      key === "arguments" || key === "inputResponses"
        ? isObject(value)
          ? null
          : "an object"
        : key === "name" || key === "requestState"
          ? typeof value === "string"
            ? null
            : "a string"
          : null;
    if (expected !== null) {
      return `\`${key}\` must be ${expected}`;
    }
  }
  return own(params, "name") === undefined ? "`name` is required" : null;
}

// JSON-RPC messages

/// The typed request rmcp read a message as, or `null` for its catch-all `CustomRequest`.
type Typed = "initialize" | "server/discover" | "ping" | "tools/list" | "tools/call" | "other" | null;

interface RpcRequest {
  kind: "request";
  /// The id as JSON text.
  id: string;
  method: string;
  /// `params` without `_meta`; `null` when absent or `null`.
  params: Record<string, unknown> | null;
  /// `params._meta`.
  meta: Record<string, unknown> | undefined;
  typed: Typed;
}

interface RpcNotification {
  kind: "notification";
  method: string;
  params: Record<string, unknown> | null;
}

type Message = RpcRequest | RpcNotification | { kind: "response" };

/// The message rmcp reads `value` as (`ClientJsonRpcMessage`), or `null` when it reads as none.
function classify(value: unknown): Message | null {
  if (!isObject(value)) return null;
  const has = (key: string) => Object.hasOwn(value, key);
  const [method, id, result, error] = [has("method"), has("id"), has("result"), has("error")];
  if (value["jsonrpc"] !== "2.0") return null;
  if (method && !result && !error) {
    const name = value["method"];
    if (typeof name !== "string") return null;
    const raw = own(value, "params");
    if (raw !== undefined && raw !== null && !isObject(raw)) return null;
    const meta = isObject(raw) ? own(raw, "_meta") : undefined;
    if (meta !== undefined && meta !== null && !isObject(meta)) return null;
    const params = isObject(raw) ? withoutMeta(raw) : null;
    if (!id) return { kind: "notification", method: name, params };
    const rid = requestId(value["id"]);
    if (rid === undefined) return null;
    const typed = typedAs(name, raw, params);
    return { kind: "request", id: rid, method: name, params, meta: isObject(meta) ? meta : undefined, typed };
  }
  if (!method && result && !error) {
    return requestId(value["id"]) === undefined ? null : { kind: "response" };
  }
  if (!method && !result && error) {
    const rid = own(value, "id");
    if (rid !== undefined && rid !== null && requestId(rid) === undefined) return null;
    const data = value["error"];
    if (!isObject(data) || typeof data["message"] !== "string") return null;
    return isI32(data["code"]) ? { kind: "response" } : null;
  }
  return null;
}

/// A serde `i32` requires an in-range integer from a [`parseJsonBytes`] value.
/// A float such as `1.0` arrives as `F64`; `1.5` arrives as a number. Both are refused.
/// Big integers are refused too, whether represented as `bigint` or out-of-range `JSON.rawJSON` text.
function isI32(value: unknown): boolean {
  if (typeof value === "bigint" || value instanceof F64 || JSON.isRawJSON(value)) return false;
  return typeof value === "number" && Number.isInteger(value) && value >= -(2 ** 31) && value < 2 ** 31;
}

function withoutMeta(params: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(params)) {
    if (key !== "_meta") out[key] = params[key];
  }
  return out;
}

/// Which typed request of rmcp's `ClientRequest` reads a request, or `null` when only `CustomRequest` does.
function typedAs(method: string, raw: unknown, params: Record<string, unknown> | null): Typed {
  switch (method) {
    case "initialize":
      return params !== null && initializeParamsRead(params) ? "initialize" : null;
    case "server/discover":
      return params !== null && Object.keys(params).length === 0 ? "server/discover" : null;
    case "ping":
      return "ping";
    case "tools/list":
      return raw === undefined || raw === null || optionalString(params, "cursor") ? "tools/list" : null;
    case "tools/call": {
      if (params === null) return null;
      const nulled = ["arguments", "inputResponses", "requestState"].some((field) => own(params, field) === null);
      return !nulled && callParamsError(params) === null ? "tools/call" : null;
    }
    default:
      return "other";
  }
}

/// Whether `params` read as rmcp's `InitializeRequestParams`.
function initializeParamsRead(params: Record<string, unknown>): boolean {
  const capabilities = own(params, "capabilities");
  const info = own(params, "clientInfo");
  if (typeof own(params, "protocolVersion") !== "string" || !isObject(capabilities) || !isObject(info)) {
    return false;
  }
  const optionalObject = (key: string) => {
    const value = own(capabilities, key);
    return value === undefined || value === null || isObject(value);
  };
  const objectMap = (key: string) => {
    const value = own(capabilities, key);
    return value === undefined || value === null || (isObject(value) && Object.values(value).every(isObject));
  };
  const roots = own(capabilities, "roots");
  const listChanged = isObject(roots) ? own(roots, "listChanged") : undefined;
  return (
    objectMap("experimental") &&
    objectMap("extensions") &&
    optionalObject("roots") &&
    (listChanged === undefined || listChanged === null || typeof listChanged === "boolean") &&
    optionalObject("sampling") &&
    optionalObject("elicitation") &&
    typeof own(info, "name") === "string" &&
    typeof own(info, "version") === "string" &&
    optionalString(info, "title") &&
    optionalString(info, "description") &&
    optionalString(info, "websiteUrl") &&
    optionalArray(info, "icons")
  );
}

function optionalArray(object: Record<string, unknown>, key: string): boolean {
  const value = own(object, key);
  return value === undefined || value === null || Array.isArray(value);
}

function optionalString(object: Record<string, unknown> | null, key: string): boolean {
  const value = object === null ? undefined : own(object, key);
  return value === undefined || value === null || typeof value === "string";
}

/// A JSON-RPC id as rmcp reads it (an `i64` or a string), as JSON text; `undefined` when it does not read.
function requestId(value: unknown): string | undefined {
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : undefined;
  }
  if (value instanceof F64) {
    const n = value.value;
    return Number.isInteger(n) && Math.abs(n) < 2 ** 53 ? String(Math.trunc(n) + 0) : undefined;
  }
  if (value !== null && typeof value === "object" && JSON.isRawJSON(value)) {
    const big = BigInt((value as { rawJSON: string }).rawJSON);
    return big >= -(2n ** 63n) && big < 2n ** 63n ? big.toString() : undefined;
  }
  return undefined;
}

/// `params._meta`'s protocol version.
function metaVersion(meta: Record<string, unknown> | undefined): string | undefined {
  const version = meta === undefined ? undefined : own(meta, META_PROTOCOL_VERSION);
  return typeof version === "string" ? version : undefined;
}

/// The `_meta` keys a 2026-07-28 request lacks.
function missingKeys(meta: Record<string, unknown> | undefined): string[] {
  const missing: string[] = [];
  if (metaVersion(meta) === undefined) missing.push(META_PROTOCOL_VERSION);
  if (!isObject(meta === undefined ? undefined : own(meta, META_CLIENT_CAPABILITIES))) {
    missing.push(META_CLIENT_CAPABILITIES);
  }
  return missing;
}

function resultMessage(id: string, result: string): string {
  return `{"jsonrpc":"2.0","id":${id},"result":${result}}`;
}

function errorMessage(id: string | undefined, error: RpcError): string {
  const data = error.data === undefined ? "" : `,"data":${oas.serializeValue(error.data)}`;
  const head = id === undefined ? `{"jsonrpc":"2.0"` : `{"jsonrpc":"2.0","id":${id}`;
  return `${head},"error":{"code":${error.code},"message":${JSON.stringify(error.message)}${data}}}`;
}

/// The status of an error answer to a request that carries its protocol version in `_meta`.
function errorStatus(code: number, malformed: boolean): number {
  if (code === -32022 || code === -32021 || code === -32020) return 400;
  if (code === -32602 && malformed) return 400;
  if (code === -32601) return 404;
  return 200;
}

// HTTP checks

function rpcResponse(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": JSON_MIME } });
}

/// A plain body without a content type, as rmcp's own answers.
/// Bun.serve adds `application/octet-stream` to a byte or text body without one, but not to a stream.
function plain(status: number, text: string, headers?: Record<string, string>): Response {
  return new Response(untypedBody(new TextEncoder().encode(text)), { status, headers });
}

function badRequest(text: string): Response {
  return new Response(text, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/// rmcp accepts any Host value with authority syntax.
/// The value parses as `http://<host>/` and has no path, query or fragment after the authority.
function hostError(headers: Headers): Response | null {
  if (headers.get("host") === null) return badRequest("Bad Request: missing Host header");
  const host = headerStr(headers, "host");
  if (host === undefined) return badRequest("Bad Request: Invalid Host header encoding");
  const url = URL.parse(`http://${host}/`);
  if (url === null || url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    return badRequest("Bad Request: Invalid Host header");
  }
  return null;
}

/// Whether `Accept` names both media types, as rmcp's `handle_post` checks it.
/// Wildcards do not count and names compare without ASCII case.
function acceptsJsonAndSse(headers: Headers): boolean {
  const accept = headerStr(headers, "accept");
  if (accept === undefined) return false;
  const types = acceptedMediaTypes(accept).map((type) => type.toLowerCase());
  return types.includes(JSON_MIME) && types.includes(SSE_MIME);
}

/// rmcp's `accepted_media_types`: the essence of each entry whose `q` parameters all pass `qualityIsAcceptable`.
function acceptedMediaTypes(accept: string): string[] {
  return splitUnquoted(accept, ",").flatMap((entry) => {
    const [essence = "", ...parameters] = splitUnquoted(entry, ";");
    const kept = parameters.every((parameter) => {
      const at = parameter.indexOf("=");
      if (at === -1) return true;
      return parameter.slice(0, at).trim().toLowerCase() !== "q" || qualityIsAcceptable(parameter.slice(at + 1).trim());
    });
    return kept ? [essence.trim()] : [];
  });
}

/// rmcp's `split_unquoted`: delimiters inside a quoted string do not split, and a backslash escapes a quote there.
function splitUnquoted(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let escaped = false;
  let start = 0;
  for (let at = 0; at < value.length; at++) {
    const character = value[at];
    if (escaped) {
      escaped = false;
    } else if (quoted && character === "\\") {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
    } else if (!quoted && character === delimiter) {
      parts.push(value.slice(start, at));
      start = at + 1;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

/// rmcp's `quality_is_acceptable`: only an explicit zero weight excludes a type.
/// A weight outside the RFC 9110 qvalue grammar is ignored, so the type still counts.
function qualityIsAcceptable(quality: string): boolean {
  const dot = quality.indexOf(".");
  const whole = dot === -1 ? quality : quality.slice(0, dot);
  const fraction = dot === -1 ? "" : quality.slice(dot + 1);
  if (fraction.length > 3 || !/^[0-9]*$/.test(fraction)) return true;
  return whole !== "0" || /[1-9]/.test(fraction);
}

function hasJsonContentType(headers: Headers): boolean {
  const value = headerStr(headers, "content-type");
  return value !== undefined && parseContentType(value, { parameters: false }).type === JSON_MIME;
}

function jsonRpcError(status: number, id: string | undefined, code: number, message: string): Response {
  return rpcResponse(status, errorMessage(id, new RpcError(code, message)));
}

/// The `MCP-Protocol-Version` header, when present, must name a known version unless `_meta` names one.
function protocolVersionHeader(headers: Headers, allowUnknown: boolean): Response | null {
  if (headers.get("mcp-protocol-version") === null) return null;
  const version = headerStr(headers, "mcp-protocol-version");
  if (version === undefined) return plain(400, "Bad Request: Invalid MCP-Protocol-Version header encoding");
  if (!allowUnknown && !(KNOWN_VERSIONS as readonly string[]).includes(version)) {
    return plain(400, `Bad Request: Unsupported MCP-Protocol-Version: ${version}`);
  }
  return null;
}

/// On `initialize`, the `MCP-Protocol-Version` header, when present, must match `params.protocolVersion`.
function headerMatchesInit(headers: Headers, body: string, id: string): Response | null {
  if (headers.get("mcp-protocol-version") === null) return null;
  const version = headerStr(headers, "mcp-protocol-version");
  if (version === undefined) {
    return jsonRpcError(400, id, -32600, "Invalid Request: MCP-Protocol-Version header is not valid UTF-8");
  }
  if (version !== body) {
    return jsonRpcError(
      400,
      id,
      -32600,
      `Invalid Request: MCP-Protocol-Version header (${version}) does not match initialize params.protocolVersion (${body})`,
    );
  }
  return null;
}

/// A request's `_meta` protocol version must match the header; a 2026-07-28 header needs `_meta`.
function requestMetaVersion(headers: Headers, message: Message): Response | null {
  if (message.kind !== "request" || message.typed === "initialize") return null;
  const header = headerStr(headers, "mcp-protocol-version");
  const version = metaVersion(message.meta);
  if (version === undefined) {
    if (message.typed === "server/discover" || (header !== undefined && header >= V_2026_07_28)) {
      const missing = missingKeys(message.meta).join(", ");
      return jsonRpcError(
        400,
        message.id,
        -32602,
        `Invalid params: request _meta is missing or has malformed required fields: ${missing}`,
      );
    }
    return null;
  }
  if (header === undefined) {
    return jsonRpcError(400, message.id, -32020, "request _meta protocolVersion requires MCP-Protocol-Version header");
  }
  if (header !== version) {
    return jsonRpcError(
      400,
      message.id,
      -32020,
      `MCP-Protocol-Version header (${header}) does not match request _meta protocolVersion (${version})`,
    );
  }
  return null;
}

/// The SEP-2243 headers (`Mcp-Method`, `Mcp-Name`) that a 2026-07-28 header asks for.
function standardHeaders(headers: Headers, message: Message): Response | null {
  const version = headerStr(headers, "mcp-protocol-version");
  if (version === undefined || version < V_2026_07_28 || message.kind === "response") return null;
  const id = message.kind === "request" ? message.id : undefined;
  const method = headers.get("mcp-method");
  if (message.kind === "request" && message.typed === "initialize") {
    if (method === null || method === "initialize") return null;
    return jsonRpcError(400, id, -32020, `Mcp-Method header \`${method}\` does not match body method \`initialize\``);
  }
  const reason = standardHeaderError(headers, message.method, message.params);
  return reason === null ? null : jsonRpcError(400, id, -32020, reason);
}

function standardHeaderError(headers: Headers, method: string, params: Record<string, unknown> | null): string | null {
  if (headers.get("mcp-method") === null) return "missing required Mcp-Method header";
  const value = headerStr(headers, "mcp-method");
  if (value === undefined) return "Mcp-Method header contains invalid characters";
  if (value !== method) return `Mcp-Method header \`${value}\` does not match body method \`${method}\``;
  const key = ["tools/call", "prompts/get"].includes(method)
    ? "name"
    : ["resources/read", "resources/subscribe", "resources/unsubscribe"].includes(method)
      ? "uri"
      : ["tasks/get", "tasks/update", "tasks/cancel"].includes(method)
        ? "taskId"
        : null;
  const expected = key === null || params === null ? undefined : own(params, key);
  if (typeof expected !== "string") return null;
  if (headers.get("mcp-name") === null) return `missing required Mcp-Name header for \`${method}\``;
  const name = headerStr(headers, "mcp-name");
  if (name === undefined) return "Mcp-Name header contains invalid characters";
  const decoded = decodeHeaderValue(name);
  if (decoded === null) return "Mcp-Name header is not valid Base64";
  if (decoded !== expected) return `Mcp-Name header \`${decoded}\` does not match body value \`${expected}\``;
  return null;
}

/// A header value, unwrapped from `=?base64?…?=`; `null` when the wrapped text is not canonical padded Base64
/// (base64's `STANDARD` engine) of UTF-8.
function decodeHeaderValue(value: string): string | null {
  if (!value.startsWith("=?base64?") || !value.endsWith("?=") || value.length < 11) return value;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(decodeBase64(value.slice(9, -2)));
  } catch (error) {
    if (error instanceof Base64Error || error instanceof TypeError) return null;
    throw error;
  }
}

// Helpers

function isObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof F64) &&
    !JSON.isRawJSON(value)
  );
}

function own(object: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(object, key) ? object[key] : undefined;
}
