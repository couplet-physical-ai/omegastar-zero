//
// The Rust code reads bundles with the `zip`, `tar` and `flate2` crates.
// Here `yauzl` reads zip files. `tar-stream` reads tar from node:zlib's streaming gunzip, one entry at a time.
// Bundle policy covers file and size budgets, path rules, symlinks and other non-regular entries, one wrapping
// folder, duplicate paths and content types.
// Each zip entry's CRC-32 is checked because the zip crate checked it and yauzl does not.
//
// `unpack` throws the module's errors (`400 invalid_spec`).
// Archives the libraries cannot read are refused with `bundle: cannot be read: ` and the library's own message.

import { Buffer } from "node:buffer";
import { Transform } from "node:stream";
import { crc32, createGunzip } from "node:zlib";

import * as tar from "tar-stream";
import * as yauzl from "yauzl";

import { invalidSpec, type ModuleError } from "../error.ts";
import { MANIFEST_FILE } from "./model.ts";

const MAX_FILES = 1000;

/** One file of a bundle: its path inside the bundle and its bytes. */
export interface File {
  path: string;
  bytes: Uint8Array;
}

/**
 * The files of a `.zip` or `.tar.gz` bundle (told apart by their first bytes), at most `maxBytes` decoded.
 * One folder that wraps every file is stripped unless the manifest sits at the root.
 */
export async function unpack(body: Uint8Array, maxBytes: number | bigint): Promise<File[]> {
  const budget = new Budget(BigInt(maxBytes));
  let files: File[];
  if (startsWith(body, [0x50, 0x4b, 0x03, 0x04])) {
    files = await zipFiles(body, budget);
  } else if (startsWith(body, [0x1f, 0x8b])) {
    files = await tarFiles(body, budget);
  } else {
    throw invalidSpec("bundle", "is neither a .zip nor a .tar.gz");
  }
  return unwrapFolder(files);
}

function startsWith(body: Uint8Array, prefix: number[]): boolean {
  return prefix.every((byte, i) => body[i] === byte);
}

/** The decoded tar stream grew past the budget plus room for headers. */
class DecodeCap extends Error {}

function corrupt(message: string): ModuleError {
  return invalidSpec("bundle", `cannot be read: ${message}`);
}

/** A library's refusal: past the decode cap the bundle is too big, anything else cannot be read. */
function unreadable(error: unknown): ModuleError {
  if (error instanceof DecodeCap) return tooBig();
  return corrupt(error instanceof Error ? error.message : String(error));
}

function bad(path: string, reason: string): ModuleError {
  return invalidSpec(`bundle/${path}`, reason);
}

function tooBig(): ModuleError {
  return invalidSpec("bundle", "decodes to more than the plugins.max_bundle_mb setting allows");
}

/** The `u64` budget, exact (`max_bytes` comes from a stored setting and may lie beyond 2^53). */
class Budget {
  files = 0;
  bytes = 0n;

  constructor(readonly maxBytes: bigint) {}

  /**
   * Reads one file through `read`, which returns at most `limit` bytes of it, once its count, its declared
   * size and its path pass. Nothing of a file over the budget is decoded.
   */
  async read(path: string, declared: number, read: (limit: number) => Promise<Uint8Array>): Promise<File> {
    this.files += 1;
    if (this.files > MAX_FILES) {
      throw invalidSpec("bundle", "has more than 1000 files");
    }
    // `max_bytes.saturating_sub(bytes)`.
    const room = this.maxBytes > this.bytes ? this.maxBytes - this.bytes : 0n;
    if (!Number.isFinite(declared) || BigInt(declared) > room) {
      throw tooBig();
    }
    checkPath(path);
    let bytes: Uint8Array;
    try {
      // `take(declared.saturating_add(1))`.
      bytes = await read(declared + 1);
    } catch (error) {
      throw unreadable(error);
    }
    if (bytes.length !== declared) {
      throw bad(path, "has a different size than its header says");
    }
    this.bytes += BigInt(declared);
    return { path, bytes };
  }
}

/**
 * The path an entry is stored under, or `null` for one that is left out (0.3.0).
 * One leading `./` goes: `tar -C dist -czf x.tgz .` writes every entry that way.
 * A zip made in the Finder carries macOS's `__MACOSX/` folder and `.DS_Store` files; they are skipped.
 * Both happen before the path rule (v0.2.5 refused them).
 */
export function entryPath(name: string): string | null {
  const path = name.startsWith("./") ? name.slice(2) : name;
  const segments = path.split("/");
  return segments[0] === "__MACOSX" || segments.at(-1) === ".DS_Store" ? null : path;
}

/** `^[A-Za-z0-9._/-]{1,200}$`, relative, without empty, `.` or `..` segments. */
function checkPath(path: string): void {
  const charsOk = /^[A-Za-z0-9._/-]*$/.test(path);
  const segmentsOk = path.split("/").every((s) => s !== "" && s !== "." && s !== "..");
  const length = Buffer.byteLength(path, "utf8");
  if (!(charsOk && segmentsOk && length >= 1 && length <= 200)) {
    throw bad(path, "paths are relative, ^[A-Za-z0-9._/-]{1,200}$, without empty, . or .. segments");
  }
}

function unwrapFolder(files: File[]): File[] {
  const atRoot = files.some((f) => f.path === MANIFEST_FILE);
  const first = files[0]?.path;
  const slash = first === undefined ? -1 : first.indexOf("/");
  const folder = first !== undefined && slash !== -1 ? `${first.slice(0, slash)}/` : null;
  if (folder !== null && !atRoot && files.every((f) => f.path.startsWith(folder))) {
    for (const file of files) {
      // `trim_start_matches` strips the folder as many times as it repeats.
      let path = file.path;
      while (path.startsWith(folder)) path = path.slice(folder.length);
      file.path = path;
    }
  }
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) throw bad(file.path, "appears twice");
    seen.add(file.path);
  }
  return files;
}

/** The `Content-Type` to serve a bundle file with, by its extension. */
export function contentType(path: string): string {
  const dot = path.lastIndexOf(".");
  const extension = dot === -1 ? "" : path.slice(dot + 1);
  switch (extension) {
    case "js":
    case "mjs":
    case "cjs":
      return "text/javascript; charset=utf-8";
    case "css":
      return "text/css; charset=utf-8";
    case "json":
    case "map":
      return "application/json";
    case "html":
      return "text/html; charset=utf-8";
    case "svg":
      return "image/svg+xml";
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "woff2":
      return "font/woff2";
    case "woff":
      return "font/woff";
    case "txt":
      return "text/plain; charset=utf-8";
    default:
      return "application/octet-stream";
  }
}

/** Up to `limit` bytes of `stream` (a byte stream without an encoding), which is closed once it holds that many. */
async function collect(stream: AsyncIterable<unknown>, limit: number): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let length = 0;
  for await (const chunk of stream) {
    const bytes = chunk as Uint8Array;
    parts.push(bytes);
    length += bytes.length;
    if (length >= limit) break;
  }
  return new Uint8Array(Buffer.concat(parts, Math.min(length, limit)));
}

// zip: yauzl

/** The zip crate's `get_unix_mode`: the Unix mode of an entry, if it has one. */
function unixMode(entry: yauzl.Entry): number | null {
  const attributes = entry.externalFileAttributes >>> 0;
  if (attributes === 0) return null;
  const mode = attributes >>> 16;
  const system = entry.versionMadeBy >> 8;
  if (system === 3) return mode & ~0o7000;
  if (system === 0) {
    const dos = attributes & 0xff;
    let dosMode = (dos & 0x10) !== 0 ? 0o040000 | 0o775 : 0o100000 | 0o664;
    if ((dos & 0x01) !== 0) dosMode &= ~0o222;
    return dosMode;
  }
  return mode !== 0 ? mode & ~0o7000 : null;
}

/** An entry's data, up to `limit` bytes; yauzl checks its size, the CRC-32 is checked here. */
async function zipData(zip: yauzl.ZipFile, entry: yauzl.Entry, limit: number): Promise<Uint8Array> {
  const data = await collect(await zip.openReadStreamPromise(entry), limit);
  if (data.length === entry.uncompressedSize && crc32(data) >>> 0 !== entry.crc32 >>> 0) {
    throw new Error("Invalid checksum");
  }
  return data;
}

async function zipFiles(body: Uint8Array, budget: Budget): Promise<File[]> {
  // The zip crate keys entries by name: a repeated name keeps its first place and its last entry.
  const entries = new Map<string, yauzl.Entry>();
  let zip: yauzl.ZipFile;
  try {
    // Names are decoded below: yauzl's own name check would also refuse folders, which the zip crate skipped.
    zip = await yauzl.fromBufferPromise(Buffer.from(body.buffer, body.byteOffset, body.byteLength), {
      decodeStrings: false,
      validateEntrySizes: true,
    });
    for await (const entry of zip.eachEntry()) entries.set(entry.fileNameRaw.toString("latin1"), entry);
  } catch (error) {
    throw unreadable(error);
  }
  const out: File[] = [];
  for (const entry of entries.values()) {
    if (entry.isEncrypted()) {
      // The zip crate refuses an encrypted entry, even a folder; yauzl refuses to open one.
      await zip.openReadStreamPromise(entry).catch((error: unknown) => {
        throw unreadable(error);
      });
    }
    // UTF-8 or CP437 by the entry's flag, backslashes kept, so the path rule sees the name as stored.
    const name = yauzl.getFileNameLowLevel(entry.generalPurposeBitFlag, entry.fileNameRaw, entry.extraFields, true);
    if (name.endsWith("/") || name.endsWith("\\")) continue;
    const path = entryPath(name);
    if (path === null) continue;
    const mode = unixMode(entry);
    if (mode !== null && (mode & 0o120000) === 0o120000) {
      throw bad(path, "is a symlink");
    }
    out.push(await budget.read(path, entry.uncompressedSize, (limit) => zipData(zip, entry, limit)));
  }
  return out;
}

// tar.gz: node:zlib gunzip and tar-stream

/** Room a decoded tar needs beyond its files: headers, padding and extension entries. */
const TAR_OVERHEAD = 32 * 1024 * 1024;

/** tar-stream reads headers without the ustar magic (v7) only with this option, which its types omit. */
const EXTRACT_OPTIONS: NonNullable<Parameters<typeof tar.extract>[0]> & { allowUnknownFormat: boolean } = {
  allowUnknownFormat: true,
};

/** The parts of tar-stream 3.3.0's extractor that read extension headers (pinned exactly in package.json). */
interface ExtensionReader {
  _header: { type: string } | null;
  _decodeLongHeader(buf: Buffer): void;
  _applyLongHeaders(): void;
}

/**
 * KEEP (v0.2.5 refusals): extension headers as the tar crate counted them.
 * tar-stream keeps the last of two GNU long names, or of two pax headers, for one member, and reads extension
 * headers that no member follows. The tar crate refused all of that.
 * So the extractor's two steps are wrapped: reading an extension header, and a member taking the pending ones.
 * A pax global header was a member too.
 * The returned function tells whether extension headers still wait at the end.
 */
function countExtensions(extract: tar.Extract): () => boolean {
  const reader = extract as unknown as ExtensionReader;
  const pending = { path: false, link: false, pax: false };
  const clear = (): void => {
    pending.path = false;
    pending.link = false;
    pending.pax = false;
  };
  const read = reader["_decodeLongHeader"].bind(reader);
  reader["_decodeLongHeader"] = (buf) => {
    const type = reader["_header"]?.type;
    if (type === "gnu-long-path" || type === "gnu-long-link-path") {
      const key = type === "gnu-long-path" ? "path" : "link";
      if (pending[key]) throw new Error("two long name entries describing the same member");
      pending[key] = true;
    } else if (type === "pax-header") {
      if (pending.pax) throw new Error("two pax extensions entries describing the same member");
      pending.pax = true;
    } else {
      clear();
    }
    read(buf);
  };
  const apply = reader["_applyLongHeaders"].bind(reader);
  reader["_applyLongHeaders"] = () => {
    clear();
    apply();
  };
  return () => pending.path || pending.link || pending.pax;
}

async function tarFiles(body: Uint8Array, budget: Budget): Promise<File[]> {
  const cap = Number(budget.maxBytes) + TAR_OVERHEAD;
  let decoded = 0;
  const gunzip = createGunzip();
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      decoded += chunk.length;
      if (decoded > cap) done(new DecodeCap());
      else done(null, chunk);
    },
  });
  const extract = tar.extract(EXTRACT_OPTIONS);
  const waiting = countExtensions(extract);
  const fail = (error: Error) => extract.destroy(error);
  gunzip.on("error", fail).pipe(counter).on("error", fail).pipe(extract);
  gunzip.end(body);
  // Entries are pulled one at a time, so the stream is decoded only as far as the bundle is read.
  const entries = extract[Symbol.asyncIterator]();
  const out: File[] = [];
  try {
    for (;;) {
      const next = await entries.next().catch((error: unknown) => {
        throw unreadable(error);
      });
      if (next.done === true) {
        if (waiting()) throw corrupt("members found describing a future member but no future member found");
        break;
      }
      const entry = next.value;
      const { size, type } = entry.header;
      // pax global headers are read by tar-stream itself and never come out as entries.
      if (type === "directory") continue;
      const name = entryPath(entry.header.name);
      if (name === null) {
        entry.resume();
        continue;
      }
      if (type !== "file" && type !== "contiguous-file") {
        throw bad(name, "is not a regular file");
      }
      out.push(await budget.read(name, size, (limit) => collect(entry, limit)));
    }
  } finally {
    extract.destroy();
    counter.destroy();
    gunzip.destroy();
  }
  return out;
}
