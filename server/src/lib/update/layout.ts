//! The versioned install: `<root>/versions/<version>+<id>/` per release, `<root>/current` and `<root>/previous`
//! pointing at two of them, and the paths people and the unit use (`/usr/local/bin/omzero`, the web app's directory)
//! as links through `current`. Switching releases is one rename of `current`.

import { lstatSync, mkdirSync, opendirSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { chmod, copyFile as copy, lstat, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import { UpdateError } from "./errors.ts";
import { sha256, sha256File } from "./sums.ts";
import { markListenStore } from "./systemd.ts";
import { BINARY } from "./unpack.ts";

/// Where the installer puts the releases.
export const DEFAULT_ROOT = "/usr/local/lib/omegastar-zero";
/// The command on the `PATH`, a link to `current/omzero`.
export const BIN_LINK = "/usr/local/bin/omzero";
/// The progress view, a link to `current/omzero-tui`.
export const TUI_LINK = "/usr/local/bin/omzero-tui";
/// The web app the server serves, a link to `current/web`.
export const WEB_LINK = "/usr/local/share/omegastar-zero/web";
/// The progress view's name in a release.
export const TUI = "omzero-tui";
/// The web app's directory in a release.
export const WEB = "web";

const VERSIONS = "versions";
const CURRENT = "current";
const PREVIOUS = "previous";

/// `Path::file_name`: the last component when it is a name.
function fileName(path: string): string | undefined {
  const name = basename(path);
  return name === "" || name === "." || name === ".." ? undefined : name;
}

/// Whether two paths name the same place (`PathBuf ==`, after the runtime normalizes them).
function samePath(a: string, b: string): boolean {
  return relative(a, b) === "";
}

/// `dir` relative to `root` when it lies inside it, else `dir` as it is.
function inside(dir: string, root: string): string {
  const rest = relative(root, dir);
  return rest === ".." || rest.startsWith(`..${sep}`) || isAbsolute(rest) ? dir : rest;
}

function io(path: string, source: unknown): UpdateError {
  return new UpdateError({ kind: "Io", path, source });
}

/// `Path::is_dir` (follows links; false when it cannot tell).
function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/// `Path::is_file`.
function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/// `fs::read_link`, `undefined` on any error.
function readLink(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined;
  }
}

/// `fs::read_dir`: the entries' names in the directory's own order, with whether each is a directory (not following
/// links, as `DirEntry::file_type`).
function readDir(path: string): { name: string; dir: boolean }[] {
  const dir = opendirSync(path);
  const entries: { name: string; dir: boolean }[] = [];
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      const known =
        entry.isFile() ||
        entry.isDirectory() ||
        entry.isSymbolicLink() ||
        entry.isBlockDevice() ||
        entry.isCharacterDevice() ||
        entry.isFIFO() ||
        entry.isSocket();
      // A file system without entry types: look, as `DirEntry::file_type` does.
      const isDirectory = known ? entry.isDirectory() : lstatSync(join(path, entry.name)).isDirectory();
      entries.push({ name: entry.name, dir: isDirectory });
    }
  } finally {
    dir.closeSync();
  }
  return entries;
}

/// Points `link` at `target` in one step: a new link beside it, renamed over it.
function relink(link: string, target: string): void {
  const fresh = `${link}.new-${process.pid}`;
  try {
    unlinkSync(fresh);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw io(fresh, error);
  }
  try {
    symlinkSync(target, fresh);
  } catch (error) {
    throw io(fresh, error);
  }
  try {
    renameSync(fresh, link);
  } catch (error) {
    throw io(link, error);
  }
}

/// Copies the file `from` to `to` with `mode`.
async function copyFile(from: string, to: string, mode: number): Promise<void> {
  try {
    await copy(from, to);
  } catch (error) {
    throw io(from, error);
  }
  try {
    await chmod(to, mode);
  } catch (error) {
    throw io(to, error);
  }
}

/// Copies the directory `from` into the new directory `to`, every directory 0755 and file 0644.
async function copyTree(from: string, to: string): Promise<void> {
  try {
    await mkdir(to, { recursive: true });
  } catch (error) {
    throw io(to, error);
  }
  try {
    await chmod(to, 0o755);
  } catch (error) {
    throw io(to, error);
  }
  let entries: { name: string; dir: boolean }[];
  try {
    entries = readDir(from);
  } catch (error) {
    throw io(from, error);
  }
  for (const entry of entries) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.dir) {
      await copyTree(source, target);
    } else {
      await copyFile(source, target, 0o644);
    }
  }
}

/// Removes the file or directory tree at `path`, when there is one.
async function remove(path: string): Promise<void> {
  try {
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    throw io(path, error);
  }
}

/// `<version>+<first 8 hex of the executable's SHA-256>`: the same release laid out twice gets the same name.
export function dirName(version: string, binary: Uint8Array): string {
  return named(version, sha256(binary));
}

function named(version: string, sum: string): string {
  return `${version}+${sum.slice(0, 8)}`;
}

/// A release as loose files: the executable, and the progress view and the web app when there are.
export interface Loose {
  binary: string;
  tui?: string | undefined;
  web?: string | undefined;
}

export class Layout {
  root: string;

  constructor(root: string) {
    this.root = root;
  }

  /// The installer's layout under [`DEFAULT_ROOT`].
  static standard(): Layout {
    return new Layout(DEFAULT_ROOT);
  }

  /// The layout `exe` runs from, when it is `<root>/versions/<dir>/omzero`.
  static ofExe(exe: string): Layout | undefined {
    const versions = dirname(dirname(exe));
    const name = fileName(exe);
    if (name === undefined) return undefined;
    const versionsName = fileName(versions);
    if (versionsName === undefined) return undefined;
    if (name !== BINARY || versionsName !== VERSIONS) return undefined;
    return new Layout(dirname(versions));
  }

  versions(): string {
    return join(this.root, VERSIONS);
  }

  /// The link to the release that runs.
  current(): string {
    return join(this.root, CURRENT);
  }

  /// The link to the release that ran before.
  previous(): string {
    return join(this.root, PREVIOUS);
  }

  /// Where downloads wait while they are checked, on the same file system as the versions.
  staging(): string {
    return join(this.root, "staging");
  }

  private resolve(link: string): string | undefined {
    const target = readLink(link);
    if (target === undefined) return undefined;
    const full = target.startsWith("/") ? target : join(this.root, target);
    return isDir(full) ? full : undefined;
  }

  /// The release directory `current` points at.
  currentDir(): string | undefined {
    return this.resolve(this.current());
  }

  /// The release directory `previous` points at.
  previousDir(): string | undefined {
    return this.resolve(this.previous());
  }

  /// The link target for `dir`: relative inside the root, so the root can move.
  private target(dir: string): string {
    return inside(dir, this.root);
  }

  /// Points `current` at `dir`.
  pointCurrent(dir: string): void {
    relink(this.current(), this.target(dir));
  }

  /// Points `previous` at `dir`.
  pointPrevious(dir: string): void {
    relink(this.previous(), this.target(dir));
  }

  /// Makes `dir` current and the release that was current the previous one.
  switch(dir: string): void {
    const was = this.currentDir();
    if (was !== undefined && !samePath(was, dir)) {
      this.pointPrevious(was);
    }
    this.pointCurrent(dir);
  }

  /// Moves the unpacked release `unpacked` into `versions/`, named by [`dirName`]; answers where it is.
  /// The same release already there is kept and `unpacked` removed.
  async adoptRelease(unpacked: string, version: string): Promise<string> {
    const binary = join(unpacked, BINARY);
    let sum: string;
    try {
      sum = await sha256File(binary);
    } catch (error) {
      throw io(binary, error);
    }
    const dir = join(this.versions(), named(version, sum));
    try {
      await mkdir(this.versions(), { recursive: true });
    } catch (error) {
      throw io(this.versions(), error);
    }
    if (isFile(join(dir, BINARY))) {
      await remove(unpacked);
      return dir;
    }
    await remove(dir);
    try {
      await rename(unpacked, dir);
    } catch (error) {
      throw io(dir, error);
    }
    return dir;
  }

  /// Copies a release from loose files into `versions/`: `binary`, and the progress view and web app when given.
  /// The installer copies what sits next to it; an older install copies what it has in place.
  async copyInRelease(version: string, files: Loose): Promise<string> {
    const staging = join(this.staging(), `copy-${process.pid}-${version}`);
    await remove(staging);
    try {
      await mkdir(staging, { recursive: true });
    } catch (error) {
      throw io(staging, error);
    }
    try {
      return await this.fill(staging, version, files);
    } catch (error) {
      await remove(staging);
      throw error;
    }
  }

  private async fill(staging: string, version: string, files: Loose): Promise<string> {
    await copyFile(files.binary, join(staging, BINARY), 0o755);
    // The installer runs the release it lays out, which takes its listening sockets from the store.
    markListenStore(staging);
    if (files.tui !== undefined && isFile(files.tui)) {
      await copyFile(files.tui, join(staging, TUI), 0o755);
    }
    if (files.web !== undefined && isDir(files.web)) {
      await copyTree(files.web, join(staging, WEB));
    }
    return await this.adoptRelease(staging, version);
  }

  /// Makes `link` a link to `current/<name>`, replacing the file or directory there; true when it changed.
  async linkToCurrent(link: string, name: string): Promise<boolean> {
    const target = join(this.current(), name);
    const now = readLink(link);
    if (now !== undefined && samePath(now, target)) return false;
    const dir = dirname(link);
    try {
      mkdirSync(dir, { recursive: true });
    } catch (error) {
      throw io(dir, error);
    }
    let realDir = false;
    try {
      realDir = (await lstat(link)).isDirectory();
    } catch {
      realDir = false;
    }
    if (realDir) {
      const old = `${link}.old-${process.pid}`;
      try {
        await rename(link, old);
      } catch (error) {
        throw io(link, error);
      }
      relink(link, target);
      await remove(old);
    } else {
      relink(link, target);
    }
    return true;
  }

  /// Removes every release but the current and the previous one, and what staging left; answers what went.
  async pruneReleases(): Promise<string[]> {
    const keep = [this.currentDir(), this.previousDir()];
    const gone: string[] = [];
    let entries: { name: string; dir: boolean }[];
    try {
      entries = readDir(this.versions());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return gone;
      throw io(this.versions(), error);
    }
    for (const entry of entries) {
      const path = join(this.versions(), entry.name);
      if (keep.some((kept) => kept !== undefined && samePath(kept, path))) continue;
      await remove(path);
      gone.push(path);
    }
    await remove(this.staging());
    return gone;
  }
}
