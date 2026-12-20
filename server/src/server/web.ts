//! The web app serves files from the web directory. Other paths fall back to `index.html`.
//!
//! v0.2.5 used tower-http 0.6's `ServeDir::new(dir)`.
//! The fallback used `ServeFile::new(dir.join("index.html"))`.
//! Bun supplies file bytes. mime-types supplies content types.
//! fresh handles `If-Modified-Since` and `If-Unmodified-Since`.
//!
//! The web app handles GET and HEAD, `Last-Modified`, single byte ranges and trailing-slash directory redirects.
//! Like `ServeDir`, it omits ETag, Cache-Control and precompressed variants.

import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";

import { fresh, preconditionFailed } from "fresh";
import type { Context } from "hono";
import { lookup } from "mime-types";
import { parse as parseRange } from "range-parser";

import { logger } from "../core/index.ts";
import { uriPath, uriQuery } from "./rejections.ts";

const log = logger("tower_http::services::fs::serve_dir");

/// Serves `dir`; a path with no file there answers `dir/index.html`.
export function webApp(dir: string): (c: Context) => Promise<Response> {
  const index = join(dir, "index.html");
  return async (c) => {
    const request = c.req.raw;
    if (request.method !== "GET" && request.method !== "HEAD") {
      return answer(405, { allow: "GET,HEAD" });
    }
    const fallback = async (): Promise<Response> => (await serve(index, request)) ?? answer(404);
    let file = fileFor(dir, uriPath(request.url));
    if (file === null) return fallback();
    if (await isDirectory(file)) {
      const requested = uriPath(request.url);
      if (!requested.endsWith("/")) {
        const query = uriQuery(request.url);
        return answer(307, { location: query === undefined ? `${requested}/` : `${requested}/?${query}` });
      }
      file = `${file}/index.html`;
    }
    return (await serve(file, request)) ?? fallback();
  };
}

function answer(status: number, headers: Record<string, string> = {}): Response {
  return new Response(null, { status, headers });
}

/// The file a request path names under `base`, or `null` for a path that leaves it (`..`, an absolute path), holds
/// a NUL byte or is not UTF-8 once percent-decoded.
function fileFor(base: string, requested: string): string | null {
  const decoded = percentDecode(requested.replace(/^\/+/, ""));
  if (decoded === null || decoded.includes("\0")) return null;
  let path = base;
  const parts = decoded.split("/");
  for (const [i, part] of parts.entries()) {
    if (part === "") {
      if (i === 0 && decoded.startsWith("/")) return null;
      continue;
    }
    if (part === ".") continue;
    if (part === "..") return null;
    path = `${path}/${part}`;
  }
  return path;
}

/// `percent_decode(..).decode_utf8()` on the built-in decoder: `%XX` escapes become bytes, a `%` without two hex
/// digits stays as it is; `null` when the bytes are not UTF-8.
export function percentDecode(text: string): string | null {
  try {
    return decodeURIComponent(text.toWellFormed().replaceAll(/%(?![0-9A-Fa-f]{2})/g, "%25"));
  } catch {
    return null;
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await Bun.file(path).stat()).isDirectory();
  } catch {
    return false;
  }
}

/// `NotFound`, `PermissionDenied` or `ENOTDIR`: the fallback answers.
function isMissing(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR";
}

/// One file, or `null` when it does not exist or cannot be read (the caller's fallback answers then).
async function serve(path: string, request: Request): Promise<Response | null> {
  const file = Bun.file(path);
  const head = request.method === "HEAD";
  let size: number;
  let lastModified: string;
  try {
    const info = await file.stat();
    // ServeDir opened the file for GET, so a file it may not read took the fallback.
    if (!head) await access(path, constants.R_OK);
    size = info.size;
    lastModified = new Date(info.mtimeMs).toUTCString();
  } catch (error) {
    if (isMissing(error)) return null;
    log.error("Failed to read file", { error: error instanceof Error ? error.message : String(error) });
    return answer(500);
  }
  // ServeDir read only these two conditional headers: If-None-Match and If-Match stay ignored (there is no ETag).
  const validators = { getHeader: (name: string) => (name === "last-modified" ? lastModified : undefined) };
  const unmodifiedSince = request.headers.get("if-unmodified-since") ?? undefined;
  if (preconditionFailed({ "if-unmodified-since": unmodifiedSince }, validators)) return answer(412);
  const modifiedSince = request.headers.get("if-modified-since") ?? undefined;
  if (fresh({ "if-modified-since": modifiedSince }, validators)) return answer(304);

  const headers: Record<string, string> = {
    "content-type": lookup(path) || "application/octet-stream",
    "accept-ranges": "bytes",
    "last-modified": lastModified,
  };
  const range = request.headers.get("range");
  if (range === null) {
    headers["content-length"] = String(size);
    return new Response(head ? null : file, { status: 200, headers });
  }
  const bounds = byteRange(range, size);
  if (bounds === null) {
    headers["content-range"] = `bytes */${size}`;
    return new Response(null, { status: 416, headers });
  }
  const [start, end] = bounds;
  headers["content-range"] = `bytes ${start}-${end}/${size}`;
  headers["content-length"] = String(end - start + 1);
  return new Response(head ? null : file.slice(start, end + 1), { status: 206, headers });
}

/// The first and last byte of a single-range `Range: bytes=…` request, clamped to the file size by range-parser.
/// Returns `null` for malformed, unsatisfiable or multi-range requests. `ServeDir` answers all three with 416.
/// Bun.serve's range handling returns 200 for several multi-range cases and applies only behind a listener.
function byteRange(header: string, size: number): [number, number] | null {
  const parsed = parseRange(size, header);
  const only = parsed.ranges[0];
  if (parsed.type !== "bytes" || parsed.code !== 0 || parsed.ranges.length !== 1 || only === undefined) return null;
  return [only.start, only.end];
}
