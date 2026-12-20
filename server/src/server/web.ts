//! The web app serves files from the web directory. Other paths fall back to `index.html`.
//!
//! v0.2.5 used tower-http 0.6's `ServeDir::new(dir)`.
//! The fallback used `ServeFile::new(dir.join("index.html"))`.
//! Bun supplies file bytes. mime-types supplies content types, with mime_guess 2.0.5's answer where the two differ.
//! fresh handles `If-Modified-Since` and `If-Unmodified-Since`.
//!
//! The web app handles GET and HEAD, `Last-Modified`, single byte ranges and trailing-slash directory redirects.
//! Like `ServeDir`, it omits ETag, Cache-Control and precompressed variants, except for one 0.3.0 addition:
//! a content-hashed Vite file under `/assets/` (`name-<hash>.<ext>`) is `Cache-Control: public, max-age=31536000,
//! immutable`, and a compressible one is sent gzip-compressed (compressed once, kept in memory) when the request's
//! Accept-Encoding allows gzip and asks for no range.

import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { join } from "node:path";
import zlib from "node:zlib";

import { fresh, preconditionFailed } from "fresh";
import type { Context } from "hono";
import { lookup } from "mime-types";
import Negotiator from "negotiator";

import { logger } from "../core/index.ts";
import MIME_GUESS from "./mime-guess.json" with { type: "json" };
import { uriPath, uriQuery } from "./rejections.ts";

/// mime_guess 2.0.5's first type for each extension where mime-types answers otherwise.
/// It is generated from mime_guess's `src/mime_types.rs`. An extension mime_guess does not know is `application/octet-stream`.
const GUESS_DIFFERS = new Map<string, string>(Object.entries(MIME_GUESS));

/// The Content-Type `ServeDir` sent: mime_guess on the extension of the file name (Rust's `Path::extension`).
function contentType(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || name === "..") return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return GUESS_DIFFERS.get(ext) ?? (lookup(`x.${ext}`) || "application/octet-stream");
}

const log = logger("tower_http::services::fs::serve_dir");

/// A Vite output file: `/assets/<name>-<8-character hash>.<ext>`. Its bytes never change under that name.
const HASHED = /^\/assets\/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;
/// Hashed files worth gzip: text, source maps, WebAssembly and uncompressed fonts. Images, woff and woff2
/// are compressed already.
const COMPRESSIBLE = new Set(["js", "mjs", "cjs", "css", "json", "map", "wasm", "svg", "txt", "html", "xml", "ttf", "otf"]);
const IMMUTABLE = "public, max-age=31536000, immutable";

/// Gzip bytes per file, made on the first request that wants them; a changed size or time makes them again.
/// Requests for a file being compressed share that one compression.
const gzipped = new Map<string, { size: number; mtimeMs: number; body: Promise<Uint8Array> }>();

/// gzip on zlib's worker threads.
function gzipAsync(bytes: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    zlib.gzip(bytes, (error, out) => (error === null ? resolve(new Uint8Array(out)) : reject(error)));
  });
}

/// The file's gzip bytes. zlib compresses on its worker threads.
/// A large bundle takes about 100 ms (a 7 MB editor), and other requests go on meanwhile.
function gzipOf(path: string, size: number, mtimeMs: number): Promise<Uint8Array> {
  const kept = gzipped.get(path);
  if (kept !== undefined && kept.size === size && kept.mtimeMs === mtimeMs) return kept.body;
  const body = Bun.file(path)
    .bytes()
    .then(gzipAsync);
  gzipped.set(path, { size, mtimeMs, body });
  // A failed compression is tried again by the next request.
  body.catch(() => {
    if (gzipped.get(path)?.body === body) gzipped.delete(path);
  });
  return body;
}

/// How a hashed asset is sent: whether gzip may be used for it.
type Hashed = { compressible: boolean };

function hashedAsset(requested: string): Hashed | null {
  const decoded = percentDecode(requested);
  if (decoded === null || !HASHED.test(decoded)) return null;
  const ext = decoded.slice(decoded.lastIndexOf(".") + 1).toLowerCase();
  return { compressible: COMPRESSIBLE.has(ext) };
}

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
      return (await serve(file, request)) ?? fallback();
    }
    return (await serve(file, request, hashedAsset(uriPath(request.url)))) ?? fallback();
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
/// `hashed` (0.3.0): the request names a content-hashed asset, which gets Cache-Control and maybe gzip.
async function serve(path: string, request: Request, hashed: Hashed | null = null): Promise<Response | null> {
  const file = Bun.file(path);
  const head = request.method === "HEAD";
  let size: number;
  let mtimeMs: number;
  let lastModified: string;
  try {
    const info = await file.stat();
    // ServeDir opened the file for GET, so a file it may not read took the fallback.
    if (!head) await access(path, constants.R_OK);
    size = info.size;
    mtimeMs = info.mtimeMs;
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
  const cached: Record<string, string> = hashed === null ? {} : { "cache-control": IMMUTABLE };
  if (hashed?.compressible === true) cached["vary"] = "accept-encoding";
  if (fresh({ "if-modified-since": modifiedSince }, validators)) return answer(304, cached);

  const headers: Record<string, string> = {
    "content-type": contentType(path),
    "accept-ranges": "bytes",
    "last-modified": lastModified,
    ...cached,
  };
  const raw = request.headers.get("range");
  // `ServeDir` ignored a Range header `HeaderValue::to_str` refuses.
  const range = raw !== null && /^[\t\x20-\x7e]*$/.test(raw) ? raw : null;
  // A HEAD on a file it may not read keeps the plain answer.
  const body = range === null && hashed?.compressible === true && acceptsGzip(request) ? await gzipOf(path, size, mtimeMs).catch(() => null) : null;
  if (body !== null) {
    headers["content-encoding"] = "gzip";
    headers["content-length"] = String(body.byteLength);
    return new Response(head ? null : body, { status: 200, headers });
  }
  if (range === null) {
    headers["content-length"] = String(size);
    return new Response(head ? null : file, { status: 200, headers });
  }
  const bounds = byteRange(range, size);
  if (bounds === null || bounds === "multipart") {
    headers["content-range"] = `bytes */${size}`;
    if (bounds === null) return new Response(null, { status: 416, headers });
    // ServeDir answered several valid ranges with this text, under the file's own content type.
    headers["content-length"] = String(MULTIPART_REFUSAL.length);
    return new Response(head ? null : MULTIPART_REFUSAL, { status: 416, headers });
  }
  const [start, end] = bounds;
  headers["content-range"] = `bytes ${start}-${end}/${size}`;
  headers["content-length"] = String(end - start + 1);
  return new Response(head ? null : file.slice(start, end + 1), { status: 206, headers });
}

/// Whether the request's Accept-Encoding allows gzip (q > 0, by name or `*`).
function acceptsGzip(request: Request): boolean {
  const accept = request.headers.get("accept-encoding");
  if (accept === null) return false;
  return new Negotiator({ headers: { "accept-encoding": accept } }).encoding(["gzip"]) === "gzip";
}

/// A `u64` as http-range-header 0.4.2's `strict_parse_u64` reads it: digits only, no leading zero, no overflow.
function strictU64(s: string): bigint | null {
  if (!/^[0-9]+$/.test(s) || (s.length > 1 && s.startsWith("0"))) return null;
  const value = BigInt(s);
  return value > 0xffff_ffff_ffff_ffffn ? null : value;
}

/// One range of the list, as `parse_inner` reads it: `[start, end]`.
/// A suffix range has a negative start; a range to the last byte has a `null` end.
function rangeSpec(text: string): [bigint, bigint | null] | null {
  const dash = text.indexOf("-");
  if (dash === -1) return null;
  const [first, last] = [text.slice(0, dash), text.slice(dash + 1)];
  if (first === "") {
    const suffix = strictU64(last);
    return suffix === null || suffix === 0n ? null : [-suffix, null];
  }
  const start = strictU64(first);
  if (start === null) return null;
  if (last === "") return [start, null];
  const end = strictU64(last);
  return end === null ? null : [start, end];
}

/// The first and last byte of a `Range` header, as tower-http 0.6.11's `ServeDir` reads it.
/// It used http-range-header 0.4.2: `parse_range_header`, then `validate`.
/// Returns `null` where `ServeDir` answered 416 with no body: a malformed or unsatisfiable header.
/// Returns `"multipart"` for several valid ranges, which `ServeDir` answered 416 with `MULTIPART_REFUSAL`. A header that is not visible ASCII is no range at all.
function byteRange(header: string, size: number): [number, number] | "multipart" | null {
  const at = header.indexOf("bytes=");
  if (at !== 0) return null;
  const list = header.slice("bytes=".length);
  if (/^[ \t]/.test(list)) return null;
  const ranges: [bigint, bigint | null][] = [];
  let failed = false;
  for (const item of list.split(",")) {
    // `trim`: no trailing blank and at most one blank in all.
    const spec = /[ \t]$/.test(item) || (item.match(/[ \t]/g)?.length ?? 0) > 1 ? null : rangeSpec(item.trim());
    if (spec === null) failed = true;
    else ranges.push(spec);
  }
  if (failed || ranges.length === 0) return null;
  // `validate`: a suffix past the file fails; each end is clamped to the last byte; a reversed range fails,
  // and with several ranges so does any overlap.
  const total = BigInt(size);
  const lastByte = total === 0n ? 0n : total - 1n;
  const bounds: [bigint, bigint][] = [];
  for (const [first, last] of ranges) {
    if (first < 0n && -first > total) return null;
    const start = first < 0n ? total + first : first;
    const end = last === null || last > lastByte ? lastByte : last;
    if (start > end) return null;
    bounds.push([start, end]);
  }
  for (let i = 0; i < bounds.length; i++) {
    for (let j = i + 1; j < bounds.length; j++) {
      const [a, b] = [bounds[i] as [bigint, bigint], bounds[j] as [bigint, bigint]];
      if (a[0] <= b[1] && b[0] <= a[1]) return null;
    }
  }
  if (bounds.length > 1) return "multipart";
  const [[start, end]] = bounds as [[bigint, bigint]];
  return [Number(start), Number(end)];
}

/// tower-http 0.6.11 `ServeDir`'s body for a request of several ranges (37 bytes).
const MULTIPART_REFUSAL = "Cannot serve multipart range requests";
