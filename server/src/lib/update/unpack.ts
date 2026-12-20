//! Unpacks a release archive into the target directory.
//! Archives contain `omzero`, plus `web/` and `omzero-tui` on Linux.
//! Other entries and paths outside the target directory are rejected.
//!
//! `node:zlib` gunzips the file as a stream. `tar-stream` reads its entries.
//!
//! The release policy accepts only regular files and directories.
//! It rejects pax global headers and entries outside the archive.
//!
//! Disk behavior matches the `tar` crate's `Entry::unpack_in`.
//! Modes use `& 0o777`; zero mtime becomes 1; existing files are replaced.
//! A trailing slash in a pre-POSIX header marks a directory.
//! Every parent resolves inside the target. The libraries supply error texts.

import { createReadStream } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { createGunzip } from "node:zlib";

import tar from "tar-stream";

import { UpdateError } from "./errors.ts";

/// The executable every release archive holds.
export const BINARY = "omzero";

type Source = tar.Extract extends AsyncIterable<infer S> ? S : never;

/// An archive item is an entry or a pax global header.
/// `tar-stream` applies global headers silently. This type exposes them so the release policy can reject them.
type Item = { kind: "entry"; entry: Source } | { kind: "global" };

/// The extractor's pax global header, the one place `tar-stream` keeps it.
interface Globals {
  _paxGlobal: unknown;
}

/// The items of the gzipped tar at `path`, read as a stream. Reading errors are `Io` errors of `path`.
async function* items(path: string): AsyncGenerator<Item> {
  // A v7 header has no magic; the `tar` crate reads it, so `tar-stream` must too (an option its types leave out).
  const options: Parameters<typeof tar.extract>[0] & { allowUnknownFormat: boolean } = { allowUnknownFormat: true };
  const extract = tar.extract(options);
  const file = createReadStream(path);
  const gunzip = createGunzip();
  const fail = (error: Error): void => {
    extract.destroy(error);
  };
  file.on("error", fail).pipe(gunzip).on("error", fail).pipe(extract);
  let global: unknown = null;
  const globalChanged = (): boolean => {
    // oxlint-disable-next-line no-underscore-dangle -- tar-stream keeps the pax global header only in this field
    const now = (extract as unknown as Globals)._paxGlobal;
    if (now === global) return false;
    global = now;
    return true;
  };
  const entries = extract[Symbol.asyncIterator]();
  try {
    for (;;) {
      let next: IteratorResult<Source>;
      try {
        next = await entries.next();
      } catch (error) {
        throw UpdateError.io(path)(error);
      }
      if (globalChanged()) yield { kind: "global" };
      if (next.done === true) return;
      const header = next.value.header;
      // A pre-POSIX header names a directory by a trailing slash (the `tar` crate's rule).
      if (header.type === "file" && header.name.endsWith("/")) header.type = "directory";
      yield { kind: "entry", entry: next.value };
    }
  } finally {
    extract.destroy();
    gunzip.destroy();
    file.destroy();
  }
}

/// Reads an entry's data to the end, keeping none of it.
async function skip(entry: Source): Promise<void> {
  for await (const _ of entry) {
    // nothing to keep
  }
}

function bad(path: string, why: string): UpdateError {
  return new UpdateError({ kind: "Archive", name: path, why });
}

/// Whether an entry path stays inside the target: plain names only, no `..`, no root.
export function inside(path: string): boolean {
  return !path.startsWith("/") && path.split("/").every((part) => part !== "..");
}

/// The entry path's names, without the empty and `.` parts.
function names(path: string): string[] {
  return path.split("/").filter((part) => part !== "" && part !== ".");
}

// Unpacking one entry (the `tar` crate's `Entry::unpack_in` with its defaults)

/// Fails unless the real path of `dir` lies in `root` (itself a real path).
async function mustBeInside(root: string, dir: string): Promise<void> {
  const real = await realpath(dir);
  const rest = relative(root, real);
  if (rest === ".." || rest.startsWith("../") || isAbsolute(rest)) {
    throw new Error(`trying to unpack outside of destination path: ${root}`);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/// Creates `dir` and the missing directories above it, checking each one's parent lies in `root` first.
async function makeParents(root: string, dir: string): Promise<void> {
  const missing: string[] = [];
  for (let at = dir; !(await exists(at)); at = dirname(at)) missing.unshift(at);
  for (const path of missing) {
    await mustBeInside(root, dirname(path));
    await mkdir(path, { recursive: true });
  }
}

/// The header's permission bits, when its mode field is a number.
function modeOf(header: tar.Header): number | undefined {
  return Number.isInteger(header.mode) ? header.mode & 0o777 : undefined;
}

async function unpackDir(entry: Source, dst: string): Promise<void> {
  await skip(entry);
  try {
    await mkdir(dst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !(await lstat(dst)).isDirectory()) throw error;
  }
  const mode = modeOf(entry.header);
  if (mode !== undefined) await chmod(dst, mode);
}

/// Opens `dst` as a new file, replacing a file there.
async function openNew(dst: string): ReturnType<typeof open> {
  try {
    return await open(dst, "wx", 0o666);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    await unlink(dst);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return await open(dst, "wx", 0o666);
}

async function unpackFile(entry: Source, dst: string): Promise<void> {
  const file = await openNew(dst);
  try {
    for await (const chunk of entry) await file.writeFile(chunk as Uint8Array);
    const seconds = entry.header.mtime.getTime() / 1000;
    if (Number.isFinite(seconds)) {
      const mtime = seconds === 0 ? 1 : seconds;
      await file.utimes(mtime, mtime);
    }
    const mode = modeOf(entry.header);
    if (mode !== undefined) await file.chmod(mode);
  } finally {
    await file.close();
  }
}

/// `Entry::unpack_in(dir)`, `root` being the real path of `dir`.
async function unpackIn(entry: Source, dir: string, root: string): Promise<void> {
  const parts = names(entry.header.name);
  if (parts.length === 0) {
    await skip(entry);
    return;
  }
  const dst = join(dir, ...parts);
  const parent = dirname(dst);
  await makeParents(root, parent);
  await mustBeInside(root, parent);
  if (entry.header.type === "directory") {
    await unpackDir(entry, dst);
  } else {
    await unpackFile(entry, dst);
  }
}

// The public functions

/// Unpacks the archive at `path` into `dir`, which must not exist yet, and makes `omzero` executable.
/// Only files and directories are taken: links, devices and a pax global header fail the whole archive.
export async function unpackArchive(path: string, dir: string): Promise<void> {
  if (await exists(dir)) {
    throw bad(dir, "the target directory already exists");
  }
  let root: string;
  try {
    await mkdir(dir, { recursive: true });
    root = await realpath(dir);
  } catch (error) {
    throw UpdateError.io(dir)(error);
  }
  for await (const item of items(path)) {
    if (item.kind === "global") {
      throw bad(path, "it holds a link or a special file");
    }
    const { entry } = item;
    const type = entry.header.type;
    if (type !== "file" && type !== "directory") {
      throw bad(path, "it holds a link or a special file");
    }
    if (!inside(entry.header.name)) {
      throw bad(path, "an entry points outside the archive");
    }
    try {
      await unpackIn(entry, dir, root);
    } catch (error) {
      throw UpdateError.io(dir)(error);
    }
  }
  const binary = join(dir, BINARY);
  let isFile = false;
  try {
    isFile = (await stat(binary)).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw bad(path, "it has no omzero");
  }
  try {
    await chmod(binary, 0o755);
  } catch (error) {
    throw UpdateError.io(binary)(error);
  }
}

/// The bytes of the file `name` at the top of the archive at `path`.
export async function readArchiveFile(path: string, name: string): Promise<Uint8Array> {
  for await (const item of items(path)) {
    if (item.kind === "global") continue;
    const { entry } = item;
    const header = entry.header;
    const found = [...(header.name.startsWith("/") ? ["/"] : []), ...names(header.name)];
    if (header.type === "file" && found.length === 1 && found[0] === name) {
      const chunks: Uint8Array[] = [];
      try {
        for await (const chunk of entry) chunks.push(chunk as Uint8Array);
      } catch (error) {
        throw UpdateError.io(path)(error);
      }
      return new Uint8Array(Buffer.concat(chunks));
    }
    try {
      await skip(entry);
    } catch (error) {
      throw UpdateError.io(path)(error);
    }
  }
  throw bad(path, "it has no omzero");
}
