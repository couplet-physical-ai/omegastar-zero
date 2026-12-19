//! Hono glue every module uses: the request context (`OmzEnv`), the actor, and request extractors that
//! reproduce axum 0.8's extractors and their rejections (crates/omz-server/src/rejections.rs turned them into
//! JSON errors under `/api/`; elsewhere they stay plain text with axum's status).
//!
//! Extractors (axum type → call):
//! - `Json<T>` → `await jsonBody(c, schema)`: 415 `Expected request with `Content-Type: application/json``
//!   unless the Content-Type parses as `application/json` or `application/*+json`; 400
//!   `Failed to parse the request body as JSON: …` for bad JSON; 422
//!   `Failed to deserialize the JSON body into the target type: …` when it does not fit. The texts after the
//!   prefix come from the serde layer (`./serde/index.ts`), which reads the Rust type from the zod schema; use its
//!   `serde(schema, { type: "u32" })` / `.meta({ serde: … })` where zod cannot tell (integer width, struct name,
//!   `deny_unknown_fields`, `#[serde(default)]`). Fields Rust typed `serde_json::Value`: read them from
//!   [`jsonValue`] (serde_json's view: sorted keys, `7.0` kept), not from the zod output.
//! - `Query<T>` → `queryParams(c, schema)`: 400 `Failed to deserialize query string: …` (serde_urlencoded: a
//!   repeated scalar key is `duplicate field`, unknown keys ignored unless the schema is strict).
//!   `Query<ListQuery>` → [`listQuery`].
//! - `Form<T>` → `await formBody(c, schema)`: 415 `Form requests must have `Content-Type: application/x-www-form-urlencoded``,
//!   422 `Failed to deserialize form body: …` (400 `Failed to deserialize form: …` on GET/HEAD).
//! - `Bytes` → `await bodyBytes(c)`, `String` → `await bodyText(c)`: 413
//!   `Failed to buffer the request body: length limit exceeded` past the route's limit ([`bodyLimit`], 2 MiB by
//!   default), 400 `Request body didn't contain valid UTF-8: …` for a `String`.
//! - `Path<String>` → [`pathParam`], `Path<Uuid>` → [`pathUuid`], `Path<i64>` → [`pathI64`] (any single
//!   primitive: [`pathValue`]), `Path<(A, B, …)>` → [`pathTuple`] / [`pathUuids`], `Path<Struct>` →
//!   [`pathStruct`]. Values are percent-decoded from the raw URL as axum does; invalid UTF-8 in any parameter of
//!   the route is 400 `Invalid URL: Invalid UTF-8 in `key``.
//! - `Multipart` → `Multipart.from(c)` then `await mp.nextField()` (streaming, multer's errors), or
//!   `await multipart(c)` for every part at once.

import type { Context, ErrorHandler, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";

import { Actor } from "./actor.ts";
import { OmzError } from "./error.ts";
import { parseJson } from "./json.ts";
import { logger } from "./log.ts";
import { headerStr, parseMime } from "./multipart.ts";
import { ListQuery } from "./page.ts";
import { deserializeForm, deserializeJson, deserializeQuery, SerdeError } from "./serde/index.ts";
import { describeUuidError, parseUuid } from "./uuid.ts";

export { Field, Multipart, multipart, type Mime, type MultipartField, parseBoundary, parseMime } from "./multipart.ts";

/// Variables every request context carries.
export interface OmzVariables {
  /// Set by the server's auth layer; absent means anonymous.
  actor: Actor;
  /// Most bytes a body extractor reads on this route; `null` means no limit. Set with [`bodyLimit`].
  bodyLimit: number | null;
  /// The TCP peer, when the server knows it (the loopback check of the local admin token needs it).
  peer: { address: string; port: number } | undefined;
  /// The body [`bodyBytes`] read, kept for [`jsonValue`] and a second read.
  bodyCache: Uint8Array | undefined;
}

/// The Hono environment of every module router: `new Hono<OmzEnv>()`.
export interface OmzEnv {
  Variables: OmzVariables;
}

/// The request's [`Actor`]: what the auth layer resolved, or anonymous.
export function actorOf(c: Context<OmzEnv>): Actor {
  return c.get("actor") ?? Actor.anonymous();
}

/// axum's `DefaultBodyLimit`: 2 MiB for every body extractor unless a route raises it.
export const DEFAULT_BODY_LIMIT = 2 * 1024 * 1024;

/// An extractor rejection: plain text with its status, turned into the JSON error shape under `/api/`.
export class Rejection extends OmzError {
  constructor(
    readonly rejectionStatus: number,
    text: string,
  ) {
    super("domain", text, { status: rejectionStatus, code: codeFor(rejectionStatus), hint: HINT });
    this.name = "Rejection";
  }

  /// The plain-text answer axum gives outside `/api/`, with its exact `content-length` as axum sent it (the
  /// JSON rejections layer reads only bodies whose size is known up front).
  toPlainResponse(): Response {
    return new Response(this.message, {
      status: this.rejectionStatus,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "content-length": String(Buffer.byteLength(this.message, "utf8")),
      },
    });
  }
}

/// axum's `MultipartError`: multer's error text (`multerText`) and the status axum gives it; the body says
/// `Request payload is too large` for the body limit.
export class MultipartError extends Rejection {
  constructor(
    status: number,
    readonly multerText: string,
  ) {
    super(status, status === 413 ? "Request payload is too large" : multerText);
    this.name = "MultipartError";
  }

  /// `MultipartError::body_text`.
  bodyText(): string {
    return this.message;
  }
}

const HINT = "Check the request against the API reference.";

function codeFor(status: number): string {
  switch (status) {
    case 422:
      return "invalid_body";
    case 415:
      return "unsupported_media_type";
    case 413:
      return "body_too_large";
    default:
      return "bad_request";
  }
}

/// `DefaultBodyLimit::max(bytes)` for the routes it wraps (`null` = `DefaultBodyLimit::disable()`).
/// The limit applies where an extractor reads the body, exactly as in axum.
export function bodyLimit(bytes: number | null): MiddlewareHandler<OmzEnv> {
  return async (c, next) => {
    c.set("bodyLimit", bytes);
    await next();
  };
}

/// The request body (`Bytes`), at most the route's body limit: 413 `Failed to buffer the request body: length
/// limit exceeded`; a body that breaks off is 400 `Failed to buffer the request body: …`.
export async function bodyBytes(c: Context<OmzEnv>): Promise<Uint8Array> {
  const cached = c.get("bodyCache");
  if (cached !== undefined) return cached;
  const limit = c.get("bodyLimit") === undefined ? DEFAULT_BODY_LIMIT : c.get("bodyLimit");
  const body = c.req.raw.body;
  if (body === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (limit !== null && size > limit) throw tooLarge();
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof Rejection) throw error;
    throw new Rejection(400, `Failed to buffer the request body: ${error instanceof Error ? error.message : String(error)}`);
  }
  const bytes = Buffer.concat(chunks);
  c.set("bodyCache", bytes);
  return bytes;
}

function tooLarge(): Rejection {
  return new Rejection(413, "Failed to buffer the request body: length limit exceeded");
}

/// The request body as text (`String`): [`bodyBytes`], then 400 `Request body didn't contain valid UTF-8: …`
/// with Rust's `Utf8Error` text.
export async function bodyText(c: Context<OmzEnv>): Promise<string> {
  const bytes = await bodyBytes(c);
  const error = utf8Error(bytes);
  if (error !== undefined) throw new Rejection(400, `Request body didn't contain valid UTF-8: ${error}`);
  // `String::from_utf8` keeps a leading byte order mark.
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

/// `str::from_utf8`'s `Utf8Error` Display, or `undefined` for valid UTF-8.
export function utf8Error(bytes: Uint8Array): string | undefined {
  let i = 0;
  while (i < bytes.length) {
    const b = bytes[i] ?? 0;
    if (b < 0x80) {
      i += 1;
      continue;
    }
    let width: number;
    let low = 0x80;
    let high = 0xbf;
    if (b >= 0xc2 && b <= 0xdf) width = 2;
    else if (b >= 0xe0 && b <= 0xef) {
      width = 3;
      if (b === 0xe0) low = 0xa0;
      if (b === 0xed) high = 0x9f;
    } else if (b >= 0xf0 && b <= 0xf4) {
      width = 4;
      if (b === 0xf0) low = 0x90;
      if (b === 0xf4) high = 0x8f;
    } else {
      return `invalid utf-8 sequence of 1 bytes from index ${i}`;
    }
    for (let k = 1; k < width; k += 1) {
      if (i + k >= bytes.length) return `incomplete utf-8 byte sequence from index ${i}`;
      const next = bytes[i + k] ?? 0;
      const ok = k === 1 ? next >= low && next <= high : next >= 0x80 && next <= 0xbf;
      if (!ok) return `invalid utf-8 sequence of ${k} bytes from index ${i}`;
    }
    i += width;
  }
  return undefined;
}

/// Whether the request's Content-Type is JSON as axum's `Json` checks it: the header is visible ASCII, parses as
/// a `mime::Mime`, its type is `application` and its subtype `json` or its suffix `+json` (any case,
/// parameters allowed: `application/json; charset=utf-8`, `application/vnd.api+json`).
export function hasJsonContentType(c: Context<OmzEnv>): boolean {
  const text = headerStr(c.req.raw.headers.get("content-type"));
  if (text === null) return false;
  const mime = parseMime(text);
  if (mime === null) return false;
  return mime.type === "application" && (mime.subtype === "json" || mime.suffix === "json");
}

/// axum's `Json<T>` extractor: 415 without a JSON content type, 400 for text that is not JSON,
/// 422 when the JSON does not fit `schema` (see the file comment).
export async function jsonBody<S extends z.ZodType>(c: Context<OmzEnv>, schema: S): Promise<z.output<S>> {
  if (!hasJsonContentType(c)) {
    throw new Rejection(415, "Expected request with `Content-Type: application/json`");
  }
  const bytes = await bodyBytes(c);
  let output: z.output<S>;
  try {
    output = deserializeJson(bytes, schema);
  } catch (error) {
    if (error instanceof SerdeError) {
      throw error.kind === "data"
        ? new Rejection(422, `Failed to deserialize the JSON body into the target type: ${error.message}`)
        : new Rejection(400, `Failed to parse the request body as JSON: ${error.message}`);
    }
    throw error;
  }
  // `serde_json::Value` fields already hold json.ts `Value` shapes (sorted keys, `F64`, raw big integers).
  return output;
}

/// Alias of [`jsonBody`].
export const readJson = jsonBody;

/// The body [`jsonBody`] read, as `serde_json::Value` holds it (keys sorted, `7.0` stays `7.0`, big integers
/// exact; see `parseJson`). Use it for fields Rust typed `serde_json::Value`, e.g. `jsonValue(c).data`.
/// Call it after `jsonBody` (or [`bodyBytes`]) read the body.
export function jsonValue(c: Context<OmzEnv>): unknown {
  const bytes = c.get("bodyCache");
  if (bytes === undefined) throw new Error("jsonValue: read the body with jsonBody first");
  return parseJson(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes));
}

/// The raw query string, as `Uri::query` gives it (after `?`, before `#`).
function rawQuery(c: Context<OmzEnv>): string {
  const url = c.req.url;
  const q = url.indexOf("?");
  if (q === -1) return "";
  const hash = url.indexOf("#", q);
  return url.slice(q + 1, hash === -1 ? undefined : hash);
}

/// axum's `Query<T>`: the query string through serde_urlencoded into `schema`; a failure is 400
/// `Failed to deserialize query string: …`.
export function queryParams<S extends z.ZodType>(c: Context<OmzEnv>, schema: S): z.output<S> {
  try {
    return deserializeQuery(rawQuery(c), schema);
  } catch (error) {
    if (error instanceof SerdeError) throw new Rejection(400, `Failed to deserialize query string: ${error.message}`);
    throw error;
  }
}

/// Alias of [`queryParams`].
export const readQuery = queryParams;

/// `Query<ListQuery>`: `limit` (a u32) and `cursor`, with serde_urlencoded's texts.
export function listQuery(c: Context<OmzEnv>): ListQuery {
  return ListQuery.fromQuery(rawQuery(c));
}

/// axum's `Form<T>`: a GET takes the query string, other methods a body with
/// `Content-Type: application/x-www-form-urlencoded…` (415 otherwise). A failure is 422
/// `Failed to deserialize form body: …`, or 400 `Failed to deserialize form: …` on GET and HEAD.
export async function formBody<S extends z.ZodType>(c: Context<OmzEnv>, schema: S): Promise<z.output<S>> {
  const method = c.req.method.toUpperCase();
  let bytes: Uint8Array;
  if (method === "GET") {
    bytes = Buffer.from(rawQuery(c), "utf8");
  } else {
    const type = headerStr(c.req.raw.headers.get("content-type"));
    if (type === null || !type.startsWith("application/x-www-form-urlencoded")) {
      throw new Rejection(415, "Form requests must have `Content-Type: application/x-www-form-urlencoded`");
    }
    bytes = await bodyBytes(c);
  }
  const getOrHead = method === "GET" || method === "HEAD";
  const fail = (detail: string) =>
    getOrHead
      ? new Rejection(400, `Failed to deserialize form: ${detail}`)
      : new Rejection(422, `Failed to deserialize form body: ${detail}`);
  try {
    return deserializeForm(bytes, schema);
  } catch (error) {
    if (error instanceof SerdeError) throw fail(error.message);
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Path parameters.

/// The route's parameters in order, percent-decoded as axum's `PercentDecodedStr` (`null` = invalid UTF-8).
function routeParams(c: Context<OmzEnv>): [string, string | null][] | undefined {
  let pattern: string;
  try {
    pattern = c.req.routePath;
  } catch {
    return undefined;
  }
  const url = c.req.url;
  const start = url.startsWith("/") ? 0 : url.indexOf("/", url.indexOf(":") + 3);
  let end = url.length;
  for (const ch of ["?", "#"]) {
    const at = url.indexOf(ch, start);
    if (at !== -1 && at < end) end = at;
  }
  const path = start === -1 ? "/" : url.slice(start, end);
  const patternParts = pattern.split("/");
  const pathParts = path.split("/");
  // A last parameter with its own pattern (`:path{.+}`, axum's `{*path}`) may span segments: it takes the rest.
  const last = patternParts.at(-1) ?? "";
  const rest = last.startsWith(":") && last.includes("{") && pathParts.length >= patternParts.length;
  if ((!rest && patternParts.length !== pathParts.length) || patternParts.some((p) => !p.startsWith(":") && p.includes("*"))) return undefined;
  const out: [string, string | null][] = [];
  for (const [i, part] of patternParts.entries()) {
    if (!part.startsWith(":")) continue;
    const name = part.slice(1).replace(/\{.*$/, "").replace(/\?$/, "");
    const raw = rest && i === patternParts.length - 1 ? pathParts.slice(i).join("/") : (pathParts[i] ?? "");
    out.push([name, percentDecode(raw)]);
  }
  return out;
}

/// `percent_decode(..).decode_utf8()` on the built-in decoder: `%XX` escapes decoded, a `%` without two hex digits
/// kept; `null` for invalid UTF-8.
function percentDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw.toWellFormed().replaceAll(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return null;
  }
}

/// The parameters as axum's `Path` sees them: 400 `Invalid URL: Invalid UTF-8 in `key`` for the first bad one.
function pathParams(c: Context<OmzEnv>): [string, string][] | undefined {
  const params = routeParams(c);
  if (params === undefined) return undefined;
  const bad = params.find(([, value]) => value === null);
  if (bad !== undefined) throw new Rejection(400, `Invalid URL: Invalid UTF-8 in \`${bad[0]}\``);
  return params as [string, string][];
}

function paramValue(c: Context<OmzEnv>, name: string): string {
  const params = pathParams(c);
  const value = params?.find(([key]) => key === name)?.[1] ?? c.req.param(name);
  if (value === undefined) throw new Rejection(500, "No paths parameters found for matched route");
  return value;
}

/// A path parameter as a string (`Path<String>`): percent-decoded from the raw URL; invalid UTF-8 in any
/// parameter of the route is 400 `Invalid URL: Invalid UTF-8 in `key``.
export function pathParam(c: Context<OmzEnv>, name: string): string {
  return paramValue(c, name);
}

/// A path parameter that must be a UUID (`Path<Uuid>`, alone, in a tuple or in a struct):
/// 400 `Invalid URL: Cannot parse `name` with value `v`: UUID parsing failed: …`.
/// Returns the UUID lower-cased and hyphenated, as `Uuid` displays it.
export function pathUuid(c: Context<OmzEnv>, name: string): string {
  const value = paramValue(c, name);
  return uuidParam(name, value);
}

function uuidParam(name: string, value: string): string {
  const parsed = parseUuid(value);
  if (typeof parsed === "string") return parsed;
  throw new Rejection(
    400,
    `Invalid URL: Cannot parse \`${name}\` with value \`${value}\`: UUID parsing failed: ${describeUuidError(parsed)}`,
  );
}

/// The Rust types a path parameter can have.
export type PathKind =
  | "string"
  | "uuid"
  | "bool"
  | "char"
  | "i8"
  | "i16"
  | "i32"
  | "i64"
  | "u8"
  | "u16"
  | "u32"
  | "u64"
  | "f32"
  | "f64";

/// The TS value of a [`PathKind`] (integers and floats as numbers).
export type PathValue<K extends PathKind> = K extends "string" | "uuid" | "char" ? string : K extends "bool" ? boolean : number;

const INT_RANGES: Partial<Record<PathKind, [bigint, bigint]>> = {
  u8: [0n, 255n],
  u16: [0n, 65_535n],
  u32: [0n, 4_294_967_295n],
  u64: [0n, 18_446_744_073_709_551_615n],
  i8: [-128n, 127n],
  i16: [-32_768n, 32_767n],
  i32: [-2_147_483_648n, 2_147_483_647n],
  i64: [-9_223_372_036_854_775_808n, 9_223_372_036_854_775_807n],
};

const FLOAT_TEXT = /^[+-]?(?:inf|infinity|nan|(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)$/i;

/// Rust's `FromStr` for a primitive; `undefined` when it fails.
function fromStr(kind: PathKind, text: string): string | number | boolean | undefined {
  const range = INT_RANGES[kind];
  if (range !== undefined) {
    const [min, max] = range;
    if (!/^[+-]?[0-9]+$/.test(text) || (min === 0n && text.startsWith("-"))) return undefined;
    const value = BigInt(text);
    return value < min || value > max ? undefined : Number(value);
  }
  switch (kind) {
    case "bool":
      return text === "true" ? true : text === "false" ? false : undefined;
    case "char":
      return [...text].length === 1 ? text : undefined;
    case "f32":
    case "f64": {
      if (!FLOAT_TEXT.test(text)) return undefined;
      const lower = text.toLowerCase().replace(/^\+/, "");
      if (lower.endsWith("inf") || lower.endsWith("infinity")) return lower.startsWith("-") ? -Infinity : Infinity;
      if (lower.endsWith("nan")) return Number.NaN;
      return Number(text);
    }
    default:
      return text;
  }
}

/// The type name axum puts in `to a `T``.
function rustName(kind: PathKind): string {
  return kind === "string" ? "String" : kind;
}

/// `Wrong number of path arguments for `Path`…` (500), when the route's parameter count is known.
function checkCount(c: Context<OmzEnv>, expected: number): [string, string][] | undefined {
  const params = pathParams(c);
  if (params !== undefined && params.length !== expected) {
    const note =
      expected === 1
        ? ". Note that multiple parameters must be extracted with a tuple `Path<(_, _)>` or a struct `Path<YourParams>`"
        : "";
    throw new Rejection(500, `Wrong number of path arguments for \`Path\`. Expected ${expected} but got ${params.length}${note}`);
  }
  return params;
}

/// A single path parameter of a primitive type (`Path<T>`): 400 `Invalid URL: Cannot parse `v` to a `T``
/// (`Path<Uuid>` texts as [`pathUuid`]).
export function pathValue<K extends PathKind>(c: Context<OmzEnv>, name: string, kind: K): PathValue<K> {
  const value = paramValue(c, name);
  if (kind === "uuid") return uuidParam(name, value) as PathValue<K>;
  const parsed = fromStr(kind, value);
  if (parsed === undefined) throw new Rejection(400, `Invalid URL: Cannot parse \`${value}\` to a \`${rustName(kind)}\``);
  return parsed as PathValue<K>;
}

/// `Path<i64>`: 400 `Invalid URL: Cannot parse `v` to a `i64``.
export function pathI64(c: Context<OmzEnv>, name: string): number {
  return pathValue(c, name, "i64");
}

/// A tuple of path parameters (`Path<(A, B, …)>`), in the route's order: 500 `Wrong number of path arguments…`
/// when the count differs; a bad UUID is 400 `Invalid URL: Cannot parse `key` with value `v`: UUID parsing
/// failed: …`, any other bad value 400 `Invalid URL: Cannot parse value at index i with value `v` to a `T``.
export function pathTuple<const T extends readonly (readonly [string, PathKind])[]>(
  c: Context<OmzEnv>,
  specs: T,
): { [I in keyof T]: T[I] extends readonly [string, infer K extends PathKind] ? PathValue<K> : never } {
  checkCount(c, specs.length);
  const out: unknown[] = [];
  for (const [index, [name, kind]] of specs.entries()) {
    const value = paramValue(c, name);
    if (kind === "uuid") {
      out.push(uuidParam(name, value));
      continue;
    }
    const parsed = fromStr(kind, value);
    if (parsed === undefined) {
      throw new Rejection(
        400,
        `Invalid URL: Cannot parse value at index ${index} with value \`${value}\` to a \`${rustName(kind)}\``,
      );
    }
    out.push(parsed);
  }
  return out as never;
}

/// `Path<(Uuid, Uuid, …)>`: the parameters `names` as UUIDs.
export function pathUuids(c: Context<OmzEnv>, names: readonly string[]): string[] {
  return pathTuple(
    c,
    names.map((name) => [name, "uuid"] as const),
  ) as string[];
}

/// A struct of path parameters (`Path<Params>`): fields by name; a bad value is 400
/// `Invalid URL: Cannot parse `key` with value `v` to a `T`` (UUIDs as [`pathUuid`]), a field the route lacks
/// 400 `Invalid URL: missing field `x``.
export function pathStruct<const T extends Record<string, PathKind>>(
  c: Context<OmzEnv>,
  fields: T,
): { [K in keyof T]: PathValue<T[K]> } {
  const params = pathParams(c);
  const out: Record<string, unknown> = {};
  const entries = params ?? Object.keys(fields).map((name) => [name, c.req.param(name) ?? ""] as [string, string]);
  for (const [name, value] of entries) {
    const kind = fields[name];
    if (kind === undefined) continue;
    if (kind === "uuid") {
      out[name] = uuidParam(name, value);
      continue;
    }
    const parsed = fromStr(kind, value);
    if (parsed === undefined) {
      throw new Rejection(400, `Invalid URL: Cannot parse \`${name}\` with value \`${value}\` to a \`${rustName(kind)}\``);
    }
    out[name] = parsed;
  }
  for (const name of Object.keys(fields)) {
    if (!(name in out)) throw new Rejection(400, `Invalid URL: missing field \`${name}\``);
  }
  return out as never;
}

// ---------------------------------------------------------------------------------------------------------------

export { upgradeWebSocket, websocket } from "./ws.ts";

const log = logger("omz_server");

/// The response for anything a handler threw: an [`OmzError`] answers with its JSON body (5xx are logged),
/// a [`Rejection`] outside `/api/` answers in plain text as axum did, and anything else is a 500 `internal_error`.
/// A request its own client aborted (`signal`) logs nothing: axum dropped its future without an answer.
export function errorResponse(error: unknown, path: string, signal?: AbortSignal): Response {
  if (error instanceof Rejection && !path.startsWith("/api/")) return error.toPlainResponse();
  if (error instanceof HTTPException) return error.getResponse();
  const omz = OmzError.from(error);
  if (omz.status() >= 500 && signal?.aborted !== true) log.error("request failed", { error: describeError(omz) });
  return omz.toResponse();
}

function describeError(error: OmzError): string {
  const cause = error.cause;
  const detail = cause instanceof Error ? `${cause.name}: ${cause.message}` : cause === undefined ? "" : String(cause);
  return detail === "" ? `${error.kind}: ${error.message}` : `${error.kind}: ${error.message}: ${detail}`;
}

/// `app.onError(onError)`: renders thrown errors with [`errorResponse`].
export const onError: ErrorHandler<OmzEnv> = (error, c) =>
  errorResponse(error, new URL(c.req.url).pathname, c.req.raw.signal);
