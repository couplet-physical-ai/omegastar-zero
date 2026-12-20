// How `/plugins/<id>/<path>` answers are cached and compressed (0.3.0).
// v0.2.5 sent every file whole as `Cache-Control: no-cache` with no validator, read from PostgreSQL each time.
//
// - Every answer carries a strong ETag made of the serving version's digest and the path.
//   A browser revalidates with If-None-Match and gets a 304 without the bytes.
// - A content-hashed chunk under `assets/` is `private, max-age=31536000, immutable`, since its bytes never change
//   under that name. Vite and Rollup name such chunks `assets/<name>-<8-character hash>.<ext>`.
//   Only a hash with a digit and a letter counts (see HASHED). A name an author may reuse is never cached for long.
//   Everything else stays `no-cache`, so the remote entry and the manifest are revalidated on each load.
// - Text, JavaScript, CSS, JSON and SVG go gzip-compressed when the request accepts gzip, as the web app's own
//   hashed assets do (server/web.ts).
// - The bytes and their gzip stay in memory by plugin, version, digest and path, up to 64 MiB in all.
//   Requests that come together for a file share one read and one compression, which runs on zlib's worker threads.

import { createHash } from "node:crypto";
import zlib from "node:zlib";

import { fresh } from "fresh";
import { LRUCache } from "lru-cache";
import Negotiator from "negotiator";

export const IMMUTABLE = "private, max-age=31536000, immutable";
export const REVALIDATE = "no-cache";

/**
 * `assets/<name>-<hash>.<ext>` with an 8-character Rollup hash that holds both a digit and a letter.
 * Only such a name changes whenever its bytes change.
 * A word in that place, even capitalised (`app-Settings.js`), is a name an author may reuse with new bytes.
 * So is a number alone (`app-20261220.js`). Both are revalidated like the rest.
 * A real hash without a digit is revalidated too: a 304 costs a round trip, a stale file costs the update.
 */
const HASHED = /^assets\/[^/]+-(?=[A-Za-z_-]{0,7}[0-9])(?=[0-9_-]{0,7}[A-Za-z])[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+$/;

/** The Cache-Control of a bundle file. */
export function cacheControl(path: string): string {
  return HASHED.test(path) ? IMMUTABLE : REVALIDATE;
}

/** Whether files of this stored type are worth gzip: text, JavaScript, CSS, JSON and SVG. */
export function compressible(contentType: string): boolean {
  const essence = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return essence.startsWith("text/") || essence === "application/json" || essence === "image/svg+xml";
}

/** Whether the request's Accept-Encoding allows gzip. */
export function acceptsGzip(headers: Headers): boolean {
  const accept = headers.get("accept-encoding");
  if (accept === null) return false;
  return new Negotiator({ headers: { "accept-encoding": accept } }).encoding(["gzip"]) === "gzip";
}

/** The strong ETag of `path` in the version with `digest`; the gzip body is another representation, another tag. */
export function etagOf(digest: string, path: string, gzip: boolean): string {
  const tag = createHash("sha256").update(`${digest}\0${path}`, "utf8").digest("hex").slice(0, 32);
  return gzip ? `"${tag}-gzip"` : `"${tag}"`;
}

/** Whether the request's If-None-Match names `etag` or is `*`, so a 304 answers it. */
export function notModified(headers: Headers, etag: string): boolean {
  const noneMatch = headers.get("if-none-match") ?? undefined;
  return fresh({ "if-none-match": noneMatch }, { getHeader: (name) => (name === "etag" ? etag : undefined) });
}

/** A file's bytes and, for a compressible type, their gzip. */
export interface Kept {
  bytes: Uint8Array<ArrayBuffer>;
  gzip: Uint8Array<ArrayBuffer> | null;
}

const KEPT = new LRUCache<string, Kept>({
  maxSize: 64 << 20,
  sizeCalculation: (entry) => entry.bytes.byteLength + (entry.gzip?.byteLength ?? 0) + 1,
});

/** The fills under way by key, so requests that come together share one read and one compression. */
const FLIGHTS = new Map<string, { compress: boolean; made: Promise<Kept> }>();

/** gzip on zlib's worker threads, so the request thread goes on meanwhile. */
function gzipAsync(bytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    zlib.gzip(bytes, (error, out) => (error === null ? resolve(new Uint8Array(out)) : reject(error)));
  });
}

/** Reads the bytes unless they are kept already, adds their gzip when asked, and keeps the result. */
async function fill(
  name: string,
  bytes: Uint8Array<ArrayBuffer> | undefined,
  compress: boolean,
  load: () => Promise<Uint8Array<ArrayBuffer>>,
): Promise<Kept> {
  const read = bytes ?? (await load());
  const made: Kept = { bytes: read, gzip: compress ? await gzipAsync(read) : null };
  KEPT.set(name, made);
  return made;
}

/**
 * The bytes of a stored file by `[plugin, version, digest, path]`, read with `load` the first time.
 * The digest pins the content, so a version deleted and uploaded again under its label gets another key.
 * Calls for a key join a fill under way. A failed fill is not kept, and the next call for its key reads the file again.
 */
export function kept(
  key: readonly string[],
  compress: boolean,
  load: () => Promise<Uint8Array<ArrayBuffer>>,
): Promise<Kept> {
  const name = key.join("\0");
  const found = KEPT.get(name);
  if (found !== undefined && (found.gzip !== null || !compress)) return Promise.resolve(found);
  const flight = FLIGHTS.get(name);
  if (flight !== undefined) {
    if (flight.compress || !compress) return flight.made;
    // The bytes are on their way without gzip. Once they are kept, the callers that want gzip share one compression.
    return flight.made.then(() => kept(key, compress, load));
  }
  const made = fill(name, found?.bytes, compress, load);
  FLIGHTS.set(name, { compress, made });
  const land = () => {
    if (FLIGHTS.get(name)?.made === made) FLIGHTS.delete(name);
  };
  made.then(land, land);
  return made;
}
