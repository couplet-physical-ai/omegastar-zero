//! Finding the latest release and downloading its assets.
//! They come from GitHub's latest-release API, or from a directory of one release's assets.
//! `OMZ_RELEASE_BASE` names that directory (a mirror, an air-gapped copy or a test), as for the npm installer.

import { createHash } from "node:crypto";
import { open, readFile } from "node:fs/promises";
import { fileURLToPathBuffer } from "node:url";

import { z } from "zod";

import {
  bool,
  deserializeJson,
  HttpClient,
  type HttpInit,
  installCryptoProvider,
  serde,
  string,
} from "../../core/index.ts";
import { CURRENT, UpdateError } from "./errors.ts";
import { Version } from "./version.ts";

/// The project whose releases servers follow.
export const REPO = "couplet-physical-ai/omegastar-zero";
/// GitHub's latest-release API for `REPO`.
export const LATEST_API = "https://api.github.com/repos/couplet-physical-ai/omegastar-zero/releases/latest";
/// A directory of one release's assets to update from instead of GitHub, the same variable the npm installer reads.
export const BASE_ENV = "OMZ_RELEASE_BASE";
/// Another latest-release API in GitHub's format, such as a GitHub Enterprise mirror.
export const API_ENV = "OMZ_RELEASE_API";
/// The optional asset that says whether servers may update to the release in place.
export const MANIFEST = "update.json";
/// The desktop app's update manifest, which also names the version.
export const DESKTOP_MANIFEST = "latest.json";
/// The word that marks a release as manual in its notes: put it on a line of its own.
export const MANUAL_MARK = "manual_upgrade";

/// How long one small request (the release, a manifest, the checksums) may take.
const SMALL_MS = 30_000;
/// How long the archive download may take.
const LARGE_MS = 30 * 60_000;
/// How long [`httpClient`] gives a connection to open.
const CONNECT_MS = 10_000;

/// A fetch function backed by core's `HttpClient`.
/// Use `httpClient()` or `(url, init) => state.http().fetch(url, init)`.
/// Set `timeoutMs` to enforce the per-request limit (`RequestBuilder::timeout`).
/// Redirects follow the client's policy.
export type HttpFetch = (url: string, init?: HttpInit) => Promise<Response>;

/// Where releases come from.
export class Source {
  /// `Api`: a latest-release API in GitHub's format. `Base`: a directory (`https://…` or `file:///…`) holding one
  /// release's assets: `update.json` or `latest.json` names its version.
  readonly kind: "Api" | "Base";
  readonly url: string;

  constructor(kind: "Api" | "Base", url: string) {
    this.kind = kind;
    this.url = url;
  }

  static api(url: string): Source {
    return new Source("Api", url);
  }

  static base(url: string): Source {
    return new Source("Base", url);
  }

  /// `BASE_ENV` first, then `API_ENV`, else GitHub.
  static fromEnv(env: (name: string) => string | undefined): Source {
    const set = (name: string): string | undefined => {
      const value = env(name);
      return value !== undefined && value.trim() !== "" ? value : undefined;
    };
    const base = set(BASE_ENV);
    if (base !== undefined) {
      let url = base.trim();
      while (url.endsWith("/")) url = url.slice(0, -1);
      return Source.base(url);
    }
    const api = set(API_ENV);
    return Source.api(api === undefined ? LATEST_API : api.trim());
  }

  /// The source as people read it.
  describe(): string {
    if (this.kind === "Api" && this.url === LATEST_API) {
      return "GitHub Releases";
    }
    return this.url;
  }

  equals(other: Source): boolean {
    return this.kind === other.kind && this.url === other.url;
  }
}

/// `update.json`: whether servers may update to this release in place. Read with `#[serde(default)]`.
export interface Manifest {
  /// The release's version, `X.Y.Z`.
  version: string;
  /// The oldest version that may update to this one in place; older servers run the installer.
  min_from: string | null;
  /// True when this release needs the installer, not an in-app update.
  manual: boolean;
  /// Where people read the release notes.
  notes_url: string | null;
}

export const Manifest = {
  /// `Manifest::default()`.
  default(): Manifest {
    return { version: "", min_from: null, manual: false, notes_url: null };
  },
};

/// A published release.
export interface Release {
  /// `X.Y.Z`.
  version: string;
  /// The release notes as published (Markdown).
  notes: string;
  /// Where people read the notes.
  notes_url: string | null;
  /// When it was published (RFC 3339).
  published_at: string | null;
  /// Asset name to download URL, as the release lists them (sorted by name, as a `BTreeMap`).
  assets: Record<string, string>;
  /// The directory every asset is under, for a release that does not list them.
  base: string | null;
  manifest: Manifest | null;
}

/// Where to download the asset `name` of `release`.
export function assetUrl(release: Release, name: string): string {
  if (Object.hasOwn(release.assets, name)) {
    return release.assets[name] as string;
  }
  if (release.base !== null) {
    return `${release.base}/${name}`;
  }
  throw new UpdateError({ kind: "NoAsset", version: release.version, name });
}

/// The start of the notes: up to `max` characters, cut at a line end when there is one.
export function excerpt(release: Release, max: number): string {
  const notes = release.notes.trim();
  const chars = Array.from(notes);
  if (chars.length <= max) {
    return notes;
  }
  const cut = chars.slice(0, max).join("");
  const nl = cut.lastIndexOf("\n");
  // Rust compares the byte index of the line end with `max / 3` characters.
  const kept = nl >= 0 && Buffer.byteLength(cut.slice(0, nl)) > Math.floor(max / 3) ? cut.slice(0, nl) : cut;
  return `${kept.trimEnd()}…`;
}

/// The methods of Rust's `Release`, for a plain `Release` object.
export const Release = { assetUrl, excerpt };

/// Whether a server on one version may install a release itself (`#[serde(tag = "verdict")]`).
export type Judgement =
  /// The release is not newer.
  | { verdict: "up_to_date" }
  /// Newer and fine to install in place.
  | { verdict: "newer" }
  /// Newer, but it needs the installer; `reason` says why.
  | { verdict: "manual"; reason: string };

/// Judges `release` for a server on `current`: only forward, never across a major version, never when the release
/// says it needs the installer, and never from older than its `min_from`.
function manualJudgement(reason: string): Judgement {
  return { verdict: "manual", reason };
}

export function judge(current: Version, release: Release): Judgement {
  const newest = Version.parse(release.version);
  if (newest.le(current)) {
    return { verdict: "up_to_date" };
  }
  if (newest.major !== current.major) {
    return manualJudgement(
      `${newest} is a new major version: update with the installer and read the upgrade notes first`,
    );
  }
  const marked = release.notes
    .split(/\r?\n/)
    .some((line) => line.trim().replace(/^`+|`+$/g, "").toLowerCase() === MANUAL_MARK);
  const manifest = release.manifest;
  if (manifest === null) {
    return marked
      ? manualJudgement(`the notes of ${newest} mark it ${MANUAL_MARK}: update with the installer`)
      : { verdict: "newer" };
  }
  if (manifest.manual || marked) {
    return manualJudgement(`${newest} is marked for a manual upgrade: update with the installer`);
  }
  if (manifest.version !== "" && !Version.parse(manifest.version).equals(newest)) {
    return manualJudgement(
      `the release ${newest} carries an update.json for ${manifest.version}: update with the installer`,
    );
  }
  if (manifest.min_from !== null && current.lt(Version.parse(manifest.min_from))) {
    return manualJudgement(`${newest} updates in place only from ${manifest.min_from} or newer: update with the installer`);
  }
  return { verdict: "newer" };
}

export const Judgement = {
  /// `Judgement::of`.
  of: judge,
  UpToDate: { verdict: "up_to_date" } as Judgement,
  Newer: { verdict: "newer" } as Judgement,
  manual(reason: string): Judgement {
    return { verdict: "manual", reason };
  },
};

/// The default download client uses platform certificates and this build's user agent.
/// It has a 10 s connection timeout and no total limit; each request sets its own limit.
export function httpClient(): HttpFetch {
  installCryptoProvider();
  const client = new HttpClient({ userAgent: `omegastar-zero/${CURRENT}`, connectTimeoutMs: CONNECT_MS });
  return (url, init) => client.fetch(url, init);
}

// URLs

/// A local path: the raw bytes (for the file system) and how it shows in messages (invalid UTF-8 as U+FFFD).
interface LocalPath {
  bytes: Buffer;
  shown: string;
}

/// Returns the local path for a `file:` URL and `undefined` for other URLs.
/// A non-`localhost` host, encoded slash, or unparsable URL causes an `Url` error with the runtime's reason.
function filePath(url: string): LocalPath | undefined {
  if (!url.startsWith("file:")) {
    return undefined;
  }
  let bytes: Buffer;
  try {
    bytes = fileURLToPathBuffer(url);
  } catch (error) {
    throw new UpdateError({ kind: "Url", url, source: error });
  }
  return { bytes, shown: bytes.toString("utf8") };
}

// Requests

/// A GET with these headers (before the client's own), limited to `timeoutMs` in all, body included.
function get(http: HttpFetch, url: string, headers: Record<string, string>, timeoutMs: number): Promise<Response> {
  return http(url, { method: "GET", headers, timeoutMs });
}

/// The bytes at `url` (`https://`, `http://` or `file://`).
export async function fetchBytes(http: HttpFetch, url: string): Promise<Uint8Array> {
  const path = filePath(url);
  if (path !== undefined) {
    try {
      return new Uint8Array(await readFile(path.bytes));
    } catch (error) {
      throw localError(url, path, error);
    }
  }
  const failed = (source: unknown): UpdateError => new UpdateError({ kind: "Http", url, source });
  let response: Response;
  try {
    response = await get(
      http,
      url,
      { "user-agent": `omegastar-zero/${CURRENT}`, accept: "application/vnd.github+json, application/json, */*" },
      SMALL_MS,
    );
  } catch (error) {
    throw failed(error);
  }
  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    throw new UpdateError({ kind: "Missing", url });
  }
  if (response.status >= 200 && response.status < 300) {
    try {
      return new Uint8Array(await response.arrayBuffer());
    } catch (error) {
      throw failed(error);
    }
  }
  void response.body?.cancel().catch(() => undefined);
  throw new UpdateError({ kind: "Status", url, status: response.status });
}

/// Rust's `release::fetch` (named `fetch` here too; `fetchBytes` avoids shadowing the global inside this file).
export { fetchBytes as fetch };

// JSON documents (serde_json), the four read here
//
// `serde_json::from_slice` parses these four documents into the Rust structs below.
// serde_json 1.0 preserves exact error texts and positions.
// Examples: "missing field `tag_name` at line 1 column 2" and
// "invalid type: null, expected a string at line 1 column 15".
// The update check displays these errors in its status.
// These core serde schemas use `deserializeJson` without paths, matching plain `from_slice`.
// Missing `Option` fields become `null`.

/// `#[serde(default)] Option<String>`.
const optString = () => serde(string().nullish(), { default: true });

/// `Manifest`: `#[serde(default)]` on the container, so every field falls back to `Manifest::default()`.
const MANIFEST_SCHEMA = serde(
  z.object({ version: string(), min_from: string().nullish(), manual: bool(), notes_url: string().nullish() }),
  { name: "Manifest", default: true },
).transform(
  (m): Manifest => ({ version: m.version, min_from: m.min_from ?? null, manual: m.manual, notes_url: m.notes_url ?? null }),
);

const ASSET_SCHEMA = serde(z.object({ name: string(), browser_download_url: string() }), { name: "GitHubAsset" });

/// What GitHub's latest-release API answers, the fields read.
const GITHUB_RELEASE_SCHEMA = serde(
  z.object({
    tag_name: string(),
    body: optString(),
    html_url: optString(),
    published_at: optString(),
    assets: serde(z.array(ASSET_SCHEMA), { default: true }),
  }),
  { name: "GitHubRelease" },
).transform((r) => ({
  tag_name: r.tag_name,
  body: r.body ?? null,
  html_url: r.html_url ?? null,
  published_at: r.published_at ?? null,
  assets: r.assets,
}));

/// The desktop app's `latest.json`, the fields read.
const DESKTOP_SCHEMA = serde(z.object({ version: string(), notes: optString(), pub_date: optString() }), {
  name: "DesktopManifest",
}).transform((d) => ({ version: d.version, notes: d.notes ?? null, pub_date: d.pub_date ?? null }));
type DesktopManifest = z.output<typeof DESKTOP_SCHEMA>;

function json<S extends z.ZodType>(bytes: Uint8Array, what: string, schema: S): z.output<S> {
  try {
    return deserializeJson(bytes, schema, { paths: false });
  } catch (error) {
    throw new UpdateError({ kind: "Json", what, source: error });
  }
}

/// Reads an `update.json` as the Rust server did (`serde_json::from_slice::<Manifest>`).
export function parseManifest(bytes: Uint8Array): Manifest {
  return json(bytes, MANIFEST, MANIFEST_SCHEMA);
}

// Finding the latest release

/// The latest release `source` offers.
export async function latest(http: HttpFetch, source: Source): Promise<Release> {
  return source.kind === "Api" ? fromApi(http, source.url) : fromBase(http, source.url);
}

/// Byte order of UTF-8 (`String`'s `Ord`), which a `BTreeMap` keeps.
function byteOrder(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

async function fromApi(http: HttpFetch, url: string): Promise<Release> {
  const found = json(await fetchBytes(http, url), url, GITHUB_RELEASE_SCHEMA);
  const version = found.tag_name.replace(/^v+/, "");
  const map = new Map<string, string>();
  for (const asset of found.assets) map.set(asset.name, asset.browser_download_url);
  const assets: Record<string, string> = {};
  for (const name of [...map.keys()].toSorted(byteOrder)) {
    Object.defineProperty(assets, name, { value: map.get(name), enumerable: true, writable: true, configurable: true });
  }
  const at = map.get(MANIFEST);
  const manifest = at === undefined ? null : json(await fetchBytes(http, at), MANIFEST, MANIFEST_SCHEMA);
  return {
    version,
    notes: found.body ?? "",
    notes_url: manifest?.notes_url ?? found.html_url,
    published_at: found.published_at,
    assets,
    base: null,
    manifest,
  };
}

async function fromBase(http: HttpFetch, base: string): Promise<Release> {
  const release = (
    version: string,
    notes: string | null,
    publishedAt: string | null,
    manifest: Manifest | null,
  ): Release => ({
    version,
    notes: notes ?? "",
    notes_url: manifest?.notes_url ?? null,
    published_at: publishedAt,
    assets: {},
    base,
    manifest,
  });
  let bytes: Uint8Array;
  try {
    bytes = await fetchBytes(http, `${base}/${MANIFEST}`);
  } catch (error) {
    if (error instanceof UpdateError && error.variant.kind === "Missing") {
      const desktop = await desktopManifest(http, base);
      if (desktop !== undefined) {
        return release(desktop.version, desktop.notes, desktop.pub_date, null);
      }
      throw new UpdateError({ kind: "NoVersion", url: base });
    }
    throw error;
  }
  const manifest = json(bytes, MANIFEST, MANIFEST_SCHEMA);
  if (manifest.version === "") {
    throw new UpdateError({ kind: "NoVersion", url: base });
  }
  const desktop = await desktopManifest(http, base);
  return release(manifest.version, desktop?.notes ?? null, desktop?.pub_date ?? null, manifest);
}

async function desktopManifest(http: HttpFetch, base: string): Promise<DesktopManifest | undefined> {
  let bytes: Uint8Array;
  try {
    bytes = await fetchBytes(http, `${base}/${DESKTOP_MANIFEST}`);
  } catch (error) {
    if (error instanceof UpdateError && error.variant.kind === "Missing") return undefined;
    throw error;
  }
  return json(bytes, DESKTOP_MANIFEST, DESKTOP_SCHEMA);
}

// Downloads

/// Bytes so far and the expected total of a download.
export class Progress {
  constructor(
    readonly done: number,
    readonly total: number | undefined,
  ) {}

  /// Whole percent, when the total is known.
  percent(): number | undefined {
    const total = this.total;
    if (total === undefined || total <= 0) return undefined;
    return Math.floor((Math.min(this.done, total) * 100) / total);
  }
}

/// `Response::content_length`: the `Content-Length` of the answer, when it states one.
function contentLength(response: Response): number | undefined {
  const value = response.headers.get("content-length");
  if (value === null || !/^[0-9]+$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/// The error of reading the local file of `url`: `Missing` when it is not there.
function localError(url: string, path: LocalPath, error: unknown): UpdateError {
  if ((error as NodeJS.ErrnoException).code === "ENOENT") {
    return new UpdateError({ kind: "Missing", url });
  }
  return new UpdateError({ kind: "Io", path: path.shown, source: error });
}

/// Copies the local file of `url` to the new file `to` as a stream, hashing it on the way; answers its SHA-256.
async function copyLocal(
  url: string,
  from: LocalPath,
  to: string,
  progress: (progress: Progress) => void,
): Promise<string> {
  let source: Awaited<ReturnType<typeof open>>;
  try {
    source = await open(from.bytes, "r");
  } catch (error) {
    throw localError(url, from, error);
  }
  try {
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(to, "w");
    } catch (error) {
      throw UpdateError.io(to)(error);
    }
    try {
      const hasher = createHash("sha256");
      let total = 0;
      const chunks = source.createReadStream({ autoClose: false })[Symbol.asyncIterator]();
      for (;;) {
        let next: IteratorResult<Buffer>;
        try {
          next = await chunks.next();
        } catch (error) {
          throw localError(url, from, error);
        }
        if (next.done === true) break;
        hasher.update(next.value);
        try {
          await file.writeFile(next.value);
        } catch (error) {
          throw UpdateError.io(to)(error);
        }
        total += next.value.length;
      }
      progress(new Progress(total, total));
      return hasher.digest("hex");
    } finally {
      await file.close().catch(() => undefined);
    }
  } finally {
    await source.close().catch(() => undefined);
  }
}

/// Downloads `url` to the new file `to`, reporting progress, and answers its SHA-256.
export async function download(
  http: HttpFetch,
  url: string,
  to: string,
  progress: (progress: Progress) => void,
): Promise<string> {
  const local = filePath(url);
  if (local !== undefined) {
    return await copyLocal(url, local, to, progress);
  }
  const failed = (source: unknown): UpdateError => new UpdateError({ kind: "Http", url, source });
  let response: Response;
  try {
    response = await get(http, url, { "user-agent": `omegastar-zero/${CURRENT}` }, LARGE_MS);
  } catch (error) {
    throw failed(error);
  }
  if (response.status === 404) {
    void response.body?.cancel().catch(() => undefined);
    throw new UpdateError({ kind: "Missing", url });
  }
  if (response.status < 200 || response.status >= 300) {
    void response.body?.cancel().catch(() => undefined);
    throw new UpdateError({ kind: "Status", url, status: response.status });
  }
  const total = contentLength(response);
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(to, "w");
  } catch (error) {
    void response.body?.cancel().catch(() => undefined);
    throw UpdateError.io(to)(error);
  }
  try {
    const hasher = createHash("sha256");
    let done = 0;
    progress(new Progress(done, total));
    const reader = response.body?.getReader();
    for (;;) {
      let chunk: { done: boolean; value?: Uint8Array } | undefined;
      try {
        chunk = reader === undefined ? undefined : await reader.read();
      } catch (error) {
        throw failed(error);
      }
      if (chunk === undefined || chunk.done) break;
      const data = chunk.value ?? new Uint8Array(0);
      hasher.update(data);
      try {
        let at = 0;
        while (at < data.length) {
          const { bytesWritten } = await file.write(data, at, data.length - at);
          at += bytesWritten;
        }
      } catch (error) {
        void reader?.cancel().catch(() => undefined);
        throw UpdateError.io(to)(error);
      }
      done += data.length;
      progress(new Progress(done, total));
    }
    try {
      await file.sync();
    } catch (error) {
      throw UpdateError.io(to)(error);
    }
    return hasher.digest("hex");
  } finally {
    await file.close().catch(() => undefined);
  }
}
