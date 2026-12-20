//! Request rejections from axum's extractors come as plain text.
//! Examples are a body that is not the expected JSON, a wrong content type, a bad path or query.
//! This turns them into the JSON error shape every other API error has.

import type { Context, MiddlewareHandler } from "hono";

import { type ErrorBody, untypedBody } from "../core/index.ts";

/// Rejection texts are short; anything longer is not one.
const MAX_TEXT = 4096;

/// How axum's extractor rejections start.
const PREFIXES = [
  "Failed to deserialize the JSON body",
  "Failed to parse the request body as JSON",
  "Expected request with `Content-Type: application/json`",
  "Failed to deserialize query string",
  "Failed to deserialize path",
  "Invalid URL",
  "Wrong number of path arguments",
  "Failed to buffer the request body",
  "Error parsing `multipart/form-data` request",
  "Invalid `boundary` for `multipart/form-data` request",
] as const;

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

/// The JSON error body for a rejection `text` with `status`, or `null` when `text` is not one.
export function asError(status: number, text: string): ErrorBody | null {
  const clientError = status >= 400 && status < 500;
  if (!clientError || !PREFIXES.some((prefix) => text.startsWith(prefix))) return null;
  return { error: { code: codeFor(status), message: text, hint: HINT } };
}

function isPlainText(response: Response): boolean {
  return response.headers.get("content-type")?.startsWith("text/plain") ?? false;
}

/// Seconds a client waits before retrying a 503: a service starting, a busy database.
export const RETRY_SECONDS = 5;

/// The path of `url` as the request line had it: percent-encoded, without the query.
export function uriPath(url: string): string {
  const scheme = url.indexOf("://");
  const start = scheme === -1 ? url.indexOf("/") : url.indexOf("/", scheme + 3);
  if (start === -1) return "/";
  let end = url.length;
  for (const mark of ["?", "#"]) {
    const at = url.indexOf(mark, start);
    if (at !== -1 && at < end) end = at;
  }
  return url.slice(start, end);
}

/// The query of `url` without the `?`, or `undefined` when it has none.
export function uriQuery(url: string): string | undefined {
  const at = url.indexOf("?");
  if (at === -1) return undefined;
  const hash = url.indexOf("#", at);
  return url.slice(at + 1, hash === -1 ? url.length : hash);
}

/// Sets a response header, copying the response first when its headers are immutable.
export function setHeader(c: Context, name: string, value: string): void {
  try {
    c.res.headers.set(name, value);
  } catch {
    const copy = new Response(c.res.body, c.res);
    copy.headers.set(name, value);
    c.res = undefined;
    c.res = copy;
  }
}

/// Replaces the context's response without Hono merging the old headers into the new one.
export function replaceResponse(c: Context, response: Response): void {
  c.res = undefined;
  c.res = response;
}

/// Returns a known-size client-error body of at most `MAX_TEXT` bytes.
/// The `content-length` must be exact, as in axum's `size_hint`. Otherwise, the result is `null`.
/// Unknown-size bodies, such as streams and proxied answers, are never read.
/// axum's `json_rejections` never buffered unknown-size bodies.
async function smallBody(response: Response): Promise<{ bytes: Uint8Array | null; response: Response }> {
  if (response.status < 400 || response.status >= 500) return { bytes: null, response };
  const declared = response.headers.get("content-length");
  if (declared === null || !/^\d+$/.test(declared) || Number(declared) > MAX_TEXT) return { bytes: null, response };
  const bytes = new Uint8Array(await response.arrayBuffer());
  // A body without a content type keeps none: Bun.serve would add `application/octet-stream` to plain bytes.
  const rebuilt = new Response(response.headers.has("content-type") ? bytes : untypedBody(bytes), response);
  return { bytes, response: rebuilt };
}

/// Rewrites plain-text rejections of `/api/` requests as JSON errors, and adds `Retry-After` to a 503;
/// other answers pass unchanged.
export const jsonRejections: MiddlewareHandler = async (c, next) => {
  const api = uriPath(c.req.url).startsWith("/api/");
  await next();
  if (!api) return;
  if (c.res.status === 503) setHeader(c, "retry-after", String(RETRY_SECONDS));
  const response = c.res;
  if (!isPlainText(response)) return;
  let read: { bytes: Uint8Array | null; response: Response };
  try {
    read = await smallBody(response);
  } catch {
    replaceResponse(c, new Response(null, response));
    return;
  }
  if (read.bytes === null) {
    if (read.response !== response) replaceResponse(c, read.response);
    return;
  }
  const error = asError(response.status, new TextDecoder().decode(read.bytes));
  if (error === null) {
    replaceResponse(c, new Response(read.bytes.byteLength === 0 ? null : read.bytes, response));
    return;
  }
  replaceResponse(
    c,
    new Response(JSON.stringify(error), { status: response.status, headers: { "content-type": "application/json" } }),
  );
};
