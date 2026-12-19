//! The MCP server at `/mcp`: the tool catalog, the tool calls and the streamable HTTP transport.
//!
//! The transport answers exactly as rmcp 3.13's `StreamableHttpService` did with `with_json_response(true)`,
//! `with_legacy_session_mode(false)` and `disable_allowed_hosts()`: stateless, one JSON-RPC message per POST,
//! the same checks in the same order, status codes, headers and texts. It is written out here rather than
//! taken from the MCP SDK, whose transport answers differently on the wire (status codes, error texts, the
//! fields it adds and its own protocol version list).

import type { Hono } from "hono";

import { type AppState, F64, type OmzEnv, openapi as oas, parseJson, VERSION } from "../../core/index.ts";
import { openapi } from "./merge.ts";
import {
  type ApiRequest,
  decodeFiles,
  FILES,
  filesSchema,
  multipart,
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

// --- the catalog ---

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
}

/// The last catalog built, shared by every request to one `/mcp` route.
export class Cache {
  catalog: Catalog | null = null;
}

/// The cached catalog when `spec` (the API description as a JSON value) is unchanged since it was built,
/// else a new one.
export function refresh(cache: Cache, spec: unknown): Catalog {
  return refreshText(cache, oas.serializeValue(spec), () => spec);
}

/// [`refresh`] keyed by `text`, any text that changes whenever the description does; `spec` gives the
/// description as a JSON value when the catalog has to be built.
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
  const catalog: Catalog = { hash, ops, tools, toolsText: `[${tools.map(toolText).join(",")}]` };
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

// --- tool calls ---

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
    return { kind: "Fixed", request: { method: asciiUppercase(method), uri: path, body: rawBody(args) } };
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

/// A tool's answer as rmcp's `CallToolResult`: one text block, the answer when it is a JSON object, and
/// whether it failed.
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

/// Sends `request` to `api` as the caller, forwarding only the caller's `Authorization` and `Cookie`. Answers
/// the status and the body as serde_json reads it (`null` when empty, the text when not JSON), or the error
/// text when the request cannot be built or the answer is too large.
export async function send(api: Hono<OmzEnv>, headers: Headers | null, request: ApiRequest): Promise<Sent> {
  if (!isToken(request.method)) {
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
  let body: string | Uint8Array<ArrayBuffer> | null = null;
  if (request.body?.kind === "Json") {
    outgoing.set("content-type", JSON_MIME);
    body = oas.serializeValue(request.body.value);
  } else if (request.body?.kind === "Form") {
    const [kind, bytes] = multipart(request.body.parts);
    outgoing.set("content-type", kind);
    body = new Uint8Array(bytes);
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

/// `request` with the method and URL as given: Bun turns unknown methods into `GET` and resolves `..` and
/// `\` in paths, where the Rust router saw the request as sent.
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

/// The whole body, or `null` when it holds more than `limit` bytes.
async function readLimited(body: ReadableStream<Uint8Array> | null, limit: number): Promise<Uint8Array | null> {
  if (body === null) {
    return new Uint8Array();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/// An answer body as `serde_json::from_slice::<Value>`, falling back to the text (invalid UTF-8 replaced).
function answerValue(bytes: Uint8Array): unknown {
  if (bytes.length === 0) {
    return null;
  }
  if (jsonError(bytes) === null) {
    try {
      return parseJson(decodeUtf8(bytes));
    } catch {
      // Not JSON after all: answered as text below.
    }
  }
  return decodeUtf8(bytes);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/// RFC 9110 token characters, which `http::Method` takes.
function isToken(text: string): boolean {
  return /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(text);
}

/// Why `http::Uri` refuses `uri`, or `null`. Only origin-form targets (`/…`) reach here.
function checkUri(uri: string): string | null {
  const bytes = new TextEncoder().encode(uri);
  if (bytes.length > 65_534) return "uri too long";
  if (bytes.length === 1) return null;
  let i = 0;
  let query = false;
  for (; i < bytes.length; i += 1) {
    const b = bytes[i] as number;
    if (b === 0x3f) {
      query = true;
      i += 1;
      break;
    }
    if (b === 0x23) return null;
    if (b < 0x80 && PATH_CHARS[b] !== true) return "invalid uri character";
  }
  if (query) {
    for (; i < bytes.length; i += 1) {
      const b = bytes[i] as number;
      if (b === 0x23) return null;
      if (b < 0x80 && QUERY_CHARS[b] !== true) return "invalid uri character";
    }
  }
  return null;
}

function charTable(valid: (b: number) => boolean): boolean[] {
  return Array.from({ length: 128 }, (_, b) => valid(b));
}

/// http's `PATH_MAP`: the ASCII bytes valid in a path besides `?` and `#`.
const PATH_CHARS = charTable(
  (b) =>
    b === 0x21 ||
    (b >= 0x24 && b <= 0x3b) ||
    b === 0x3d ||
    (b >= 0x40 && b <= 0x5f) ||
    (b >= 0x61 && b <= 0x7a) ||
    b === 0x7c ||
    b === 0x7e ||
    b === 0x22 ||
    b === 0x7b ||
    b === 0x7d,
);

/// http's `QUERY_MAP`: the ASCII bytes valid in a query besides `#`.
const QUERY_CHARS = charTable((b) => b === 0x21 || (b >= 0x24 && b <= 0x3b) || b === 0x3d || (b >= 0x3f && b <= 0x7e));

// --- the MCP handler ---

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
  async catalog(): Promise<Catalog> {
    const doc = await openapi(this.state);
    return refreshText(this.cache, oas.serializeOpenApi(doc), () => oas.openApiValue(doc));
  }

  /// `tools/call`: a fixed tool, else an operation's tool; an unknown name is an invalid-params error.
  async callTool(params: Record<string, unknown>, headers: Headers | null): Promise<ToolResult | RpcError> {
    const name = params["name"] as string;
    const given = own(params, "arguments");
    const args = isObject(given) ? given : {};
    let call = fixedCall(name, args);
    if (call === null) {
      const catalog = await this.catalog();
      const op = catalog.ops.find((o) => o.toolName() === name);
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
    const syntax = jsonError(bytes);
    if (syntax !== null) {
      return rpcResponse(400, errorMessage(undefined, new RpcError(-32700, `Parse error: ${syntax}`)));
    }
    const value = parseJson(decodeUtf8(bytes));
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
      : (headerStr(headers.get("mcp-protocol-version")) ?? V_2025_03_26);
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

/// The version an `initialize` answers with: the client's when it has `initialize` and is known, else the
/// newest one that has `initialize`.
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

/// serde's error for `params` read as `CallToolRequestParams`, or `null` when they read.
function callParamsError(params: Record<string, unknown>): string | null {
  for (const key of Object.keys(params).toSorted(oas.compareKeys)) {
    const value = params[key];
    const expected =
      key === "arguments" || key === "inputResponses"
        ? isObject(value)
          ? null
          : "a map"
        : key === "name" || key === "requestState"
          ? typeof value === "string"
            ? null
            : "a string"
          : null;
    if (expected !== null) {
      return `invalid type: ${unexpected(value)}, expected ${expected}`;
    }
  }
  return own(params, "name") === undefined ? "missing field `name`" : null;
}

/// A JSON value as serde_json names it in an `invalid type` error.
function unexpected(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return `boolean \`${value}\``;
  if (typeof value === "string") return `string ${rustDebug(value)}`;
  if (Array.isArray(value)) return "sequence";
  if (typeof value === "number") {
    return Number.isInteger(value) ? `integer \`${value}\`` : `floating point \`${formatFloat(value)}\``;
  }
  if (value instanceof F64) return `floating point \`${formatFloat(value.value)}\``;
  if (JSON.isRawJSON(value)) return `integer \`${(value as { rawJSON: string }).rawJSON}\``;
  return "map";
}

function formatFloat(n: number): string {
  return new F64(n).toString();
}

/// A string as Rust's `{:?}` writes it.
function rustDebug(text: string): string {
  let out = '"';
  for (const ch of text) {
    const code = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (code === 0) out += "\\0";
    else if (code < 0x20 || (code >= 0x7f && code < 0xa0)) out += `\\u{${code.toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

// --- JSON-RPC messages ---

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
    const code = data["code"];
    return typeof code === "number" && Number.isInteger(code) && code >= -(2 ** 31) && code < 2 ** 31
      ? { kind: "response" }
      : null;
  }
  return null;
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

// --- HTTP checks ---

function rpcResponse(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": JSON_MIME } });
}

/// A plain body without a content type, as rmcp's own answers.
function plain(status: number, text: string, headers?: Record<string, string>): Response {
  return new Response(new TextEncoder().encode(text), { status, headers });
}

function badRequest(text: string): Response {
  return new Response(text, { status: 400, headers: { "content-type": "text/plain; charset=utf-8" } });
}

/// A header value as `HeaderValue::to_str` reads it: `null` when missing or not visible ASCII.
function headerStr(value: string | null): string | null {
  return value !== null && /^[\t\x20-\x7e]*$/.test(value) ? value : null;
}

/// rmcp's Host check: any host passes, but the header must read as an authority.
function hostError(headers: Headers): Response | null {
  const host = headers.get("host");
  if (host === null) return badRequest("Bad Request: missing Host header");
  if (headerStr(host) === null) return badRequest("Bad Request: Invalid Host header encoding");
  if (!isAuthority(host)) return badRequest("Bad Request: Invalid Host header");
  return null;
}

/// The bytes http's `URI_CHARS` allows, as http's `AUTHORITY_MAP` sorts them.
const AUTHORITY_CHARS = charTable(
  (b) =>
    b === 0x21 ||
    b === 0x23 ||
    b === 0x24 ||
    (b >= 0x26 && b <= 0x3b) ||
    b === 0x3d ||
    (b >= 0x3f && b <= 0x5b) ||
    b === 0x5d ||
    b === 0x5f ||
    (b >= 0x61 && b <= 0x7a) ||
    b === 0x7e,
);

/// Whether `text` parses as `http::uri::Authority`.
function isAuthority(text: string): boolean {
  if (text.length === 0) return false;
  let colons = 0;
  let open = false;
  let close = false;
  let percent = false;
  let at = text.length;
  for (let i = 0; i < text.length; i += 1) {
    const b = text.charCodeAt(i);
    const ch = text[i];
    if (b >= 0x80 || !AUTHORITY_CHARS[b]) {
      if (ch !== "%") return false;
      percent = true;
    } else if (ch === "/" || ch === "?" || ch === "#") {
      return false;
    } else if (ch === ":") {
      if (colons >= 8) return false;
      colons += 1;
    } else if (ch === "[") {
      if (percent || open) return false;
      open = true;
    } else if (ch === "]") {
      if (!open || close) return false;
      close = true;
      colons = 0;
      percent = false;
    } else if (ch === "@") {
      at = i;
      colons = 0;
      percent = false;
    }
  }
  return open === close && colons <= 1 && at !== text.length - 1 && !percent;
}

/// `s.split(delimiter)` that leaves delimiters inside double quotes alone.
function splitUnquoted(value: string, delimiter: string): string[] {
  const out: string[] = [];
  let quoted = false;
  let escaped = false;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
    } else if (quoted && ch === "\\") {
      escaped = true;
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (!quoted && ch === delimiter) {
      out.push(value.slice(start, i));
      start = i + 1;
    }
  }
  out.push(value.slice(start));
  return out;
}

/// A weight that excludes its media range: zero, written with at most three fraction digits.
function qualityAcceptable(quality: string): boolean {
  const dot = quality.indexOf(".");
  const whole = dot < 0 ? quality : quality.slice(0, dot);
  const fraction = dot < 0 ? "" : quality.slice(dot + 1);
  if (fraction.length > 3 || !/^[0-9]*$/.test(fraction)) {
    return true;
  }
  return whole !== "0" || /[1-9]/.test(fraction);
}

/// Whether `Accept` names both `application/json` and `text/event-stream` with a weight above zero.
function acceptsJsonAndSse(headers: Headers): boolean {
  const accept = headerStr(headers.get("accept"));
  let json = false;
  let sse = false;
  for (const entry of accept === null ? [] : splitUnquoted(accept, ",")) {
    const [first, ...parameters] = splitUnquoted(entry, ";");
    const essence = (first ?? "").trim().toLowerCase();
    const weighted = parameters.every((parameter) => {
      const eq = parameter.indexOf("=");
      if (eq < 0) return true;
      return parameter.slice(0, eq).trim().toLowerCase() !== "q" || qualityAcceptable(parameter.slice(eq + 1).trim());
    });
    if (weighted) {
      json ||= essence === JSON_MIME;
      sse ||= essence === SSE_MIME;
    }
  }
  return json && sse;
}

function hasJsonContentType(headers: Headers): boolean {
  const value = headerStr(headers.get("content-type"));
  if (value === null) return false;
  const semi = value.indexOf(";");
  return (semi < 0 ? value : value.slice(0, semi)).trim().toLowerCase() === JSON_MIME;
}

function jsonRpcError(status: number, id: string | undefined, code: number, message: string): Response {
  return rpcResponse(status, errorMessage(id, new RpcError(code, message)));
}

/// The `MCP-Protocol-Version` header, when present, must name a known version unless `_meta` names one.
function protocolVersionHeader(headers: Headers, allowUnknown: boolean): Response | null {
  const raw = headers.get("mcp-protocol-version");
  if (raw === null) return null;
  const version = headerStr(raw);
  if (version === null) return plain(400, "Bad Request: Invalid MCP-Protocol-Version header encoding");
  if (!allowUnknown && !(KNOWN_VERSIONS as readonly string[]).includes(version)) {
    return plain(400, `Bad Request: Unsupported MCP-Protocol-Version: ${version}`);
  }
  return null;
}

/// On `initialize`, the `MCP-Protocol-Version` header, when present, must match `params.protocolVersion`.
function headerMatchesInit(headers: Headers, body: string, id: string): Response | null {
  const raw = headers.get("mcp-protocol-version");
  if (raw === null) return null;
  const version = headerStr(raw);
  if (version === null) {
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
  const header = headerStr(headers.get("mcp-protocol-version"));
  const version = metaVersion(message.meta);
  if (version === undefined) {
    if (message.typed === "server/discover" || (header !== null && header >= V_2026_07_28)) {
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
  if (header === null) {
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
  const version = headerStr(headers.get("mcp-protocol-version"));
  if (version === null || version < V_2026_07_28 || message.kind === "response") return null;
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
  const raw = headers.get("mcp-method");
  if (raw === null) return "missing required Mcp-Method header";
  const value = headerStr(raw);
  if (value === null) return "Mcp-Method header contains invalid characters";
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
  const nameRaw = headers.get("mcp-name");
  if (nameRaw === null) return `missing required Mcp-Name header for \`${method}\``;
  const name = headerStr(nameRaw);
  if (name === null) return "Mcp-Name header contains invalid characters";
  const decoded = decodeHeaderValue(name);
  if (decoded === null) return "Mcp-Name header is not valid Base64";
  if (decoded !== expected) return `Mcp-Name header \`${decoded}\` does not match body value \`${expected}\``;
  return null;
}

/// A header value, unwrapped from `=?base64?…?=`; `null` when the wrapped text is not Base64 of UTF-8.
function decodeHeaderValue(value: string): string | null {
  if (!value.startsWith("=?base64?") || !value.endsWith("?=") || value.length < 11) return value;
  const inner = value.slice(9, -2);
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(inner)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(inner, "base64"));
  } catch {
    return null;
  }
}

// --- serde_json's syntax errors ---

class SerdeSyntax {
  constructor(readonly text: string) {}
}

const EOF_LIST = "EOF while parsing a list";
const EOF_OBJECT = "EOF while parsing an object";
const EOF_STRING = "EOF while parsing a string";
const EOF_VALUE = "EOF while parsing a value";

/// serde_json's error for `bytes` read as one JSON value (`from_slice`), position included, or `null` when
/// they read: its syntax, number range, string escapes, UTF-8 and nesting limit.
export function jsonError(bytes: Uint8Array): string | null {
  try {
    new SerdeReader(bytes).document();
    return null;
  } catch (error) {
    if (error instanceof SerdeSyntax) return error.text;
    throw error;
  }
}

class SerdeReader {
  private i = 0;
  private depth = 128;

  constructor(private readonly b: Uint8Array) {}

  document(): void {
    this.value();
    if (this.whitespace() !== undefined) this.peekError("trailing characters");
  }

  private fail(index: number, message: string): never {
    const before = this.b.subarray(0, index);
    const start = before.lastIndexOf(0x0a) + 1;
    let line = 1;
    for (let k = 0; k < start; k += 1) if (this.b[k] === 0x0a) line += 1;
    throw new SerdeSyntax(`${message} at line ${line} column ${index - start}`);
  }

  private error(message: string): never {
    this.fail(this.i, message);
  }

  private peekError(message: string): never {
    this.fail(Math.min(this.b.length, this.i + 1), message);
  }

  private whitespace(): number | undefined {
    for (;;) {
      const c = this.b[this.i];
      if (c === 0x20 || c === 0x0a || c === 0x09 || c === 0x0d) this.i += 1;
      else return c;
    }
  }

  private isDigit(c: number | undefined): boolean {
    return c !== undefined && c >= 0x30 && c <= 0x39;
  }

  private value(): void {
    const c = this.whitespace();
    if (c === undefined) this.peekError(EOF_VALUE);
    if (c === 0x6e) {
      this.i += 1;
      this.ident("ull");
    } else if (c === 0x74) {
      this.i += 1;
      this.ident("rue");
    } else if (c === 0x66) {
      this.i += 1;
      this.ident("alse");
    } else if (c === 0x2d) {
      this.i += 1;
      this.number(this.i - 1);
    } else if (this.isDigit(c)) {
      this.number(this.i);
    } else if (c === 0x22) {
      this.i += 1;
      this.string();
    } else if (c === 0x5b || c === 0x7b) {
      this.depth -= 1;
      if (this.depth === 0) this.peekError("recursion limit exceeded");
      this.i += 1;
      if (c === 0x5b) this.seq();
      else this.map();
      this.depth += 1;
    } else {
      this.peekError("expected value");
    }
  }

  private ident(rest: string): void {
    for (let k = 0; k < rest.length; k += 1) {
      if (this.i >= this.b.length) this.error(EOF_VALUE);
      const c = this.b[this.i] as number;
      this.i += 1;
      if (c !== rest.charCodeAt(k)) this.error("expected ident");
    }
  }

  private number(start: number): void {
    if (this.i >= this.b.length) this.error(EOF_VALUE);
    const first = this.b[this.i] as number;
    this.i += 1;
    if (first === 0x30) {
      if (this.isDigit(this.b[this.i])) this.peekError("invalid number");
    } else if (this.isDigit(first)) {
      while (this.isDigit(this.b[this.i])) this.i += 1;
    } else {
      this.error("invalid number");
    }
    if (this.b[this.i] === 0x2e) {
      this.i += 1;
      const digits = this.i;
      while (this.isDigit(this.b[this.i])) this.i += 1;
      if (this.i === digits) this.peekError(this.i < this.b.length ? "invalid number" : EOF_VALUE);
    }
    if (this.b[this.i] === 0x65 || this.b[this.i] === 0x45) {
      this.i += 1;
      if (this.b[this.i] === 0x2b || this.b[this.i] === 0x2d) this.i += 1;
      if (this.i >= this.b.length) this.error(EOF_VALUE);
      const digit = this.b[this.i];
      this.i += 1;
      if (!this.isDigit(digit)) this.error("invalid number");
      while (this.isDigit(this.b[this.i])) this.i += 1;
    }
    const text = new TextDecoder().decode(this.b.subarray(start, this.i));
    if (!Number.isFinite(Number(text))) this.error("number out of range");
  }

  private string(): void {
    const start = this.i;
    for (;;) {
      while (this.i < this.b.length) {
        const c = this.b[this.i] as number;
        if (c === 0x22 || c === 0x5c || c < 0x20) break;
        this.i += 1;
      }
      if (this.i === this.b.length) this.error(EOF_STRING);
      const c = this.b[this.i];
      this.i += 1;
      if (c === 0x22) {
        const bad = invalidUtf8At(this.b, start, this.i - 1);
        if (bad >= 0) {
          const back = this.i - 1 - bad;
          this.fail(Math.max(this.i - back, lineStart(this.b, this.i)), "invalid unicode code point");
        }
        return;
      }
      if (c === 0x5c) this.escape();
      else this.error("control character (\\u0000-\\u001F) found while parsing a string");
    }
  }

  private escape(): void {
    if (this.i >= this.b.length) this.error(EOF_STRING);
    const c = this.b[this.i] as number;
    this.i += 1;
    if ([0x22, 0x5c, 0x2f, 0x62, 0x66, 0x6e, 0x72, 0x74].includes(c)) return;
    if (c !== 0x75) this.error("invalid escape");
    const n = this.hex4();
    if (n >= 0xdc00 && n <= 0xdfff) this.error("lone leading surrogate in hex escape");
    if (n < 0xd800 || n > 0xdbff) return;
    for (const expected of [0x5c, 0x75]) {
      if (this.i >= this.b.length) this.error(EOF_STRING);
      const next = this.b[this.i];
      this.i += 1;
      if (next !== expected) this.error("unexpected end of hex escape");
    }
    const n2 = this.hex4();
    if (n2 < 0xdc00 || n2 > 0xdfff) this.error("lone leading surrogate in hex escape");
  }

  private hex4(): number {
    if (this.b.length - this.i < 4) {
      this.i = this.b.length;
      this.error(EOF_STRING);
    }
    const text = String.fromCharCode(...this.b.subarray(this.i, this.i + 4));
    this.i += 4;
    if (!/^[0-9a-fA-F]{4}$/.test(text)) this.error("invalid escape");
    return Number.parseInt(text, 16);
  }

  private seq(): void {
    let first = true;
    for (;;) {
      const c = this.whitespace();
      if (c === undefined) this.peekError(EOF_LIST);
      if (c === 0x5d) break;
      if (first) {
        first = false;
      } else if (c === 0x2c) {
        this.i += 1;
        const next = this.whitespace();
        if (next === 0x5d) this.peekError("trailing comma");
        if (next === undefined) this.peekError(EOF_VALUE);
      } else {
        this.peekError("expected `,` or `]`");
      }
      this.value();
    }
    this.i += 1;
  }

  private map(): void {
    let first = true;
    for (;;) {
      let c = this.whitespace();
      if (c === undefined) this.peekError(EOF_OBJECT);
      if (c === 0x7d) break;
      if (first) {
        first = false;
      } else if (c === 0x2c) {
        this.i += 1;
        c = this.whitespace();
        if (c === 0x7d) this.peekError("trailing comma");
        if (c === undefined) this.peekError(EOF_VALUE);
      } else {
        this.peekError("expected `,` or `}`");
      }
      if (c !== 0x22) this.peekError("key must be a string");
      this.i += 1;
      this.string();
      const colon = this.whitespace();
      if (colon === undefined) this.peekError(EOF_OBJECT);
      if (colon !== 0x3a) this.peekError("expected `:`");
      this.i += 1;
      this.value();
    }
    this.i += 1;
  }
}

function lineStart(b: Uint8Array, index: number): number {
  return b.subarray(0, index).lastIndexOf(0x0a) + 1;
}

/// The offset of the first byte of `b[start..end]` that is not valid UTF-8 (as Rust's `from_utf8`), or -1.
function invalidUtf8At(b: Uint8Array, start: number, end: number): number {
  let i = start;
  const cont = (k: number) => k < end && ((b[k] as number) & 0xc0) === 0x80;
  while (i < end) {
    const c = b[i] as number;
    if (c < 0x80) {
      i += 1;
      continue;
    }
    const need = c >= 0xc2 && c <= 0xdf ? 1 : c >= 0xe0 && c <= 0xef ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : 0;
    if (need === 0 || i + 1 >= end) return i;
    const c1 = b[i + 1] as number;
    const [low, high] =
      c === 0xe0 ? [0xa0, 0xbf] : c === 0xed ? [0x80, 0x9f] : c === 0xf0 ? [0x90, 0xbf] : c === 0xf4 ? [0x80, 0x8f] : [0x80, 0xbf];
    if (c1 < low || c1 > high) return i;
    for (let k = 2; k <= need; k += 1) if (!cont(i + k)) return i;
    i += need + 1;
  }
  return -1;
}

// --- helpers ---

function asciiUppercase(text: string): string {
  return text.replace(/[a-z]+/g, (s) => s.toUpperCase());
}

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
