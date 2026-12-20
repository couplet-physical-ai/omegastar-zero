// The plugin registry's handlers.
//
// Handlers follow the module convention `(c, state) => Promise<Response>` and throw `OmzError`s.
// Rust handlers returned `Err`.
// Extractors run in Rust's handler-argument order: path, then JSON body. They run before the handler body.
// A malformed body is refused before the permission check, as in Rust.
// `add_version` took the raw `Request`. It checks permission and looks up the plugin before reading the body.

import { createHash } from "node:crypto";
import { STATUS_CODES } from "node:http";

import type { Context } from "hono";
import { z } from "zod";

import {
  type Actor,
  actorOf,
  type AppState,
  audit,
  bodyBytes,
  compareUtf8,
  deserializeJson,
  type Executor,
  fromValue,
  headerStr,
  json,
  jsonParam,
  Multipart,
  OmzError,
  type OmzEnv,
  pathParam,
  Rejection,
  SerdeError,
  sqlState,
  string,
  type Tx,
} from "../../../core/index.ts";
import { asU64 } from "../apis/spec.ts";
import { type Audience, AudienceSchema, audienceReaches, serializeAudience, type Viewer, viewerOf } from "../audience.ts";
import { body } from "../body.ts";
import { pagedAll } from "../paged.ts";
import { invalidInput, invalidSpec, signedIn } from "../error.ts";
import * as settings from "../settings.ts";
import { contentType, type File, unpack } from "./archive.ts";
import { acceptsGzip, cacheControl, compressible, etagOf, kept, notModified } from "./cache.ts";
import { decodeStored, defaultRemoteName, isPluginId } from "./index.ts";
import {
  defaultContributes,
  defaultManifest,
  MANIFEST_FILE,
  type Manifest,
  manifestJson,
  ManifestSchema,
  type PluginIngest,
  PluginPatchSchema,
  PluginPutSchema,
  type PluginSummary,
  type PluginVersion,
  type RemoteVersion,
  RemoteVersionSchema,
  serializeManifest,
  serializePluginIngest,
  serializePluginPatch,
  serializePluginSummary,
} from "./model.ts";

const ADMIN = "platform:admin";
const MANIFEST_TIMEOUT_MS = 5_000;

interface PluginRow {
  id: string;
  name: string;
  description: string;
  icon: string | null;
  enabled: boolean;
  audience: Audience;
  current_version: string | null;
}

interface VersionRow {
  version: string;
  digest: string;
  url: string | null;
  manifest: Manifest;
  /** chrono's text of the `timestamptz`. */
  created_at: string;
}

const PLUGIN = "SELECT id, name, description, icon, enabled, audience, current_version FROM omz.platform_plugins";

function pluginRow(r: Record<string, unknown>): PluginRow {
  return {
    id: r["id"] as string,
    name: r["name"] as string,
    description: r["description"] as string,
    icon: (r["icon"] ?? null) as string | null,
    enabled: r["enabled"] as boolean,
    audience: decodeStored("audience", AudienceSchema, r["audience"]) as Audience,
    current_version: (r["current_version"] ?? null) as string | null,
  };
}

/** Runs a query, turning a driver failure into the error sqlx's would have become. */
async function run<T>(query: () => Promise<T>): Promise<T> {
  try {
    return await query();
  } catch (error) {
    throw OmzError.from(error);
  }
}

/** Admins see every plugin; others only the enabled ones that reach them. */
function visible(actor: Actor, viewer: Viewer | null, plugin: PluginRow): boolean {
  return actor.can(ADMIN) || (plugin.enabled && audienceReaches(plugin.audience, viewer));
}

async function summary(conn: Executor, plugin: PluginRow): Promise<PluginSummary> {
  const raw = await run(() =>
    conn.unsafe(
      "SELECT version, digest, url, manifest, created_at FROM omz.platform_plugin_versions " +
        "WHERE plugin_id = $1 ORDER BY created_at DESC, version",
      [plugin.id],
    ),
  );
  const rows: VersionRow[] = raw.map((r) => ({
    version: r["version"] as string,
    digest: r["digest"] as string,
    url: (r["url"] ?? null) as string | null,
    manifest: decodeStored("manifest", ManifestSchema, r["manifest"]) as Manifest,
    created_at: r["created_at"] as string,
  }));
  const current = rows.find((v) => plugin.current_version != null && plugin.current_version === v.version);
  const contributes = current === undefined ? defaultContributes() : structuredClone(current.manifest.contributes);
  const versions: PluginVersion[] = rows.map((v) => ({
    version: v.version,
    digest: v.digest,
    source: { kind: v.url !== null ? "url" : "upload", url: v.url },
    created_at: v.created_at,
  }));
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    icon: plugin.icon,
    enabled: plugin.enabled,
    audience: plugin.audience,
    current_version: plugin.current_version,
    contributes,
    versions,
  };
}

async function row(conn: Executor, id: string): Promise<PluginRow> {
  const found = await run(() => conn.unsafe(`${PLUGIN} WHERE id = $1`, [id]));
  const first = found[0];
  if (first === undefined) throw OmzError.notFound("plugin");
  return pluginRow(first);
}

/** `GET /api/v1/platform/plugins` (`platform.plugins.list`): all of them for admins, the enabled ones that reach the caller for others. */
export async function list(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  signedIn(actor);
  const conn = state.db().pool();
  const rows = (await run(() => conn.unsafe(`${PLUGIN} ORDER BY id`))).map(pluginRow);
  const viewer = await viewerOf(
    state,
    actor,
    rows.map((p) => p.audience),
  );
  const out: PluginSummary[] = [];
  for (const plugin of rows.filter((p) => visible(actor, viewer, p))) {
    out.push(await summary(conn, plugin));
  }
  return json(c, pagedAll(out.map(serializePluginSummary)));
}

/** `GET /api/v1/platform/plugins/{id}` (`platform.plugins.get`): one plugin with its versions. */
export async function get(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  signedIn(actor);
  const conn = state.db().pool();
  const plugin = await row(conn, id);
  const viewer = await viewerOf(state, actor, [plugin.audience]);
  if (!visible(actor, viewer, plugin)) throw OmzError.notFound("plugin");
  return json(c, serializePluginSummary(await summary(conn, plugin)));
}

/** Records the change in the audit log, answering the plugin as it is now (the caller's transaction commits it). */
async function audited(tx: Tx, actor: Actor, id: string, verb: string, data: unknown): Promise<PluginSummary> {
  await audit.record(tx, actor, `platform.plugin.${verb}`, `platform/plugins/${id}`, data);
  const plugin = await row(tx, id);
  return summary(tx, plugin);
}

/**
 * Runs `work` in a transaction that commits when it returns and rolls back when it throws, with `work`'s own error
 * (core's `transaction`), as a Rust transaction dropped by `?` did.
 */
async function transaction<T>(state: AppState, work: (tx: Tx) => Promise<T>): Promise<T> {
  const db = state.db();
  try {
    return await db.transaction(work);
  } catch (error) {
    throw OmzError.from(error);
  }
}

/** `PUT /api/v1/platform/plugins/{id}` (`platform.plugins.put`): register a plugin, or rename it (admin). */
export async function put(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const input = await body(c, PluginPutSchema);
  actor.require(ADMIN);
  if (!isPluginId(id)) {
    throw invalidSpec("id", "must be 2-4 dot-separated lowercase parts, such as acme.board");
  }
  // JS `trim`, where Rust's `str::trim` also trimmed U+0085 and kept U+FEFF (release note).
  if (input.name.trim() === "") throw invalidSpec("name", "must not be empty");
  const out = await transaction(state, async (tx) => {
    await run(() =>
      tx.unsafe(
        "INSERT INTO omz.platform_plugins (id, name, description, icon, updated_by) VALUES ($1, $2, $3, $4, $5) " +
          "ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, icon = EXCLUDED.icon, " +
          "updated_at = now(), updated_by = EXCLUDED.updated_by",
        [id, input.name.trim(), input.description, input.icon ?? null, actor.person() ?? null],
      ),
    );
    return audited(tx, actor, id, "put", { name: input.name });
  });
  return json(c, serializePluginSummary(out));
}

/** `PATCH /api/v1/platform/plugins/{id}` (`platform.plugins.update`): enable or disable, audience, current version (admin). */
export async function patch(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const input = await body(c, PluginPatchSchema);
  actor.require(ADMIN);
  const out = await transaction(state, async (tx) => {
    const plugin = await row(tx, id);
    if (input.current_version != null) {
      const version = input.current_version;
      const [known] = await run(() =>
        tx.unsafe(
          "SELECT EXISTS (SELECT 1 FROM omz.platform_plugin_versions WHERE plugin_id = $1 AND version = $2)",
          [id, version],
        ),
      );
      if (known?.["exists"] !== true) {
        throw invalidInput("current_version", "is not a version of this plugin");
      }
    }
    if (input.enabled === true && (input.current_version ?? plugin.current_version) == null) {
      throw OmzError.conflict("no_version", "the plugin has no version to run yet");
    }
    await run(() =>
      tx.unsafe(
        "UPDATE omz.platform_plugins SET enabled = $2, audience = $3, current_version = $4, updated_at = now(), " +
          "updated_by = $5 WHERE id = $1",
        [
          id,
          input.enabled ?? plugin.enabled,
          jsonParam(tx, serializeAudience(input.audience ?? plugin.audience)),
          input.current_version ?? plugin.current_version ?? null,
          actor.person() ?? null,
        ],
      ),
    );
    return audited(tx, actor, id, "update", serializePluginPatch(input));
  });
  return json(c, serializePluginSummary(out));
}

/** `DELETE /api/v1/platform/plugins/{id}` (`platform.plugins.delete`): a plugin and every version of it (admin). */
export async function del(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  actor.require(ADMIN);
  await transaction(state, async (tx) => {
    const gone = await run(() => tx.unsafe("DELETE FROM omz.platform_plugins WHERE id = $1", [id]));
    if (gone.count === 0) throw OmzError.notFound("plugin");
    await audit.record(tx, actor, "platform.plugin.delete", `platform/plugins/${id}`, {});
  });
  return c.body(null, 204);
}

function alnum(ch: string): boolean {
  return (ch >= "0" && ch <= "9") || (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

/** A version's label: `^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`. */
export function isVersion(version: string): boolean {
  const chars = [...version];
  const first = chars[0];
  return (
    first !== undefined &&
    alnum(first) &&
    Buffer.byteLength(version, "utf8") <= 64 &&
    chars.slice(1).every((ch) => alnum(ch) || ".+_-".includes(ch))
  );
}

/** What a new version is made of before it is stored. */
export interface Incoming {
  url: string | null;
  manifest: Manifest;
  files: File[];
  warnings: string[];
}

export function digestOf(input: Incoming): string {
  const hash = createHash("sha256");
  if (input.url != null) {
    hash.update(input.url, "utf8");
    hash.update(manifestJson(input.manifest), "utf8");
  }
  const files = input.files.toSorted((a, b) => compareUtf8(a.path, b.path));
  for (const entry of files) {
    hash.update(entry.path, "utf8");
    hash.update(new Uint8Array([0]));
    hash.update(createHash("sha256").update(entry.bytes).digest());
  }
  return hash.digest("hex");
}

/**
 * `serde_json::from_slice::<Manifest>(bytes)`: the manifest, or serde_json's error text (`… at line L column C`),
 * read by core's serde layer.
 */
function readManifest(bytes: Uint8Array): Manifest | SerdeError {
  try {
    return deserializeJson(bytes, ManifestSchema, { paths: false }) as Manifest;
  } catch (error) {
    if (error instanceof SerdeError) return error;
    throw error;
  }
}

export function fromBundle(files: File[]): Incoming {
  const manifestFile = files.find((f) => f.path === MANIFEST_FILE);
  let manifest: Manifest;
  if (manifestFile === undefined) {
    manifest = defaultManifest();
  } else {
    const read = readManifest(manifestFile.bytes);
    if (read instanceof SerdeError) throw invalidSpec(`bundle/${MANIFEST_FILE}`, read.message);
    manifest = read;
  }
  const entry = manifest.remote?.entry ?? "remoteEntry.js";
  const warnings: string[] = [];
  if (!files.some((f) => f.path === entry)) {
    warnings.push(`the bundle has no ${entry}, the remote entry clients load`);
  }
  if (Object.keys(manifest.exposes).length === 0) {
    warnings.push(`no exposes: add ${MANIFEST_FILE} with exposes so pages can render the plugin`);
  }
  return { url: null, manifest, files, warnings };
}

/** `str::eq_ignore_ascii_case`. */
function eqIgnoreAsciiCase(a: string, b: string): boolean {
  return asciiLower(a) === asciiLower(b);
}

function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
}

/**
 * `from_url`. When the client disconnects, axum drops the handler future and aborts the manifest fetch.
 * The request's `signal` carries that cancellation to the fetch.
 */
async function fromUrl(state: AppState, input: RemoteVersion, signal?: AbortSignal): Promise<Incoming> {
  const stored = await settings.value(state.db().pool(), settings.URL_HOSTS);
  let hosts: string[];
  try {
    hosts = fromValue(z.array(string()), stored);
  } catch (error) {
    throw OmzError.json(error);
  }
  const rest = input.url.startsWith("https://")
    ? input.url.slice("https://".length)
    : input.url.startsWith("http://")
      ? input.url.slice("http://".length)
      : null;
  const host = rest?.split(/[/:?]/)[0] ?? "";
  if (host === "") throw invalidInput("url", "must be an http or https URL");
  if (hosts.length > 0 && !hosts.some((h) => eqIgnoreAsciiCase(h, host))) {
    throw invalidInput("url", "its host is not in the plugins.url_hosts setting");
  }
  const warnings: string[] = [];
  let manifest: Manifest;
  if (input.manifest != null) {
    manifest = input.manifest;
  } else {
    const fetched = await fetchManifest(state, input.url, signal);
    if (typeof fetched === "string") {
      warnings.push(`no manifest read next to the entry (${fetched}); the plugin has no exposes yet`);
      manifest = defaultManifest();
    } else {
      manifest = fetched;
    }
  }
  return { url: input.url, manifest, files: [], warnings };
}

/** `StatusCode`'s `Display`: `404 Not Found`, with node:http's reason phrases. */
function statusText(status: number): string {
  return `${status} ${STATUS_CODES[status] ?? "<unknown status code>"}`;
}

/**
 * Reads `omegastar-plugin.json` from the remote entry's folder.
 * Returns why it could not be read: an HTTP status, or the message from the client, body read or manifest parse.
 * A 5 second timeout aborts the request and body read, as reqwest's `timeout` does.
 * The request's `signal` also aborts the fetch when Rust drops the handler future.
 * An abort by `signal` is rethrown because the client is gone and nothing can answer.
 */
export async function fetchManifest(state: AppState, entry: string, signal?: AbortSignal): Promise<Manifest | string> {
  const slash = entry.lastIndexOf("/");
  const folder = slash === -1 ? entry : entry.slice(0, slash);
  let response: Response;
  try {
    response = await state.http().fetch(`${folder}/${MANIFEST_FILE}`, { method: "GET", timeoutMs: MANIFEST_TIMEOUT_MS, signal });
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return errorText(error);
  }
  if (!(response.status >= 200 && response.status < 300)) {
    await response.body?.cancel().catch(() => {});
    return `HTTP ${statusText(response.status)}`;
  }
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await response.arrayBuffer());
  } catch (error) {
    if (signal?.aborted === true) throw error;
    return errorText(error);
  }
  const read = readManifest(bytes);
  return read instanceof SerdeError ? read.message : read;
}

/** The message of a failed fetch or body read: the client's own text. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The text an extractor rejection answers with (`body_text()`); anything else is rethrown. */
function rejectionText(error: unknown): string {
  if (error instanceof Rejection) return error.message;
  throw error;
}

/**
 * Reads the first field named `bundle` or `file`, following axum's multer-backed `Multipart` behavior.
 * Fields are read in order. Earlier fields are skipped, and nothing after the match is pulled from the body.
 * The route's 200 MiB body limit applies to the bytes actually read.
 * Every multer error becomes `400 invalid_input` on `bundle`, with its text.
 */
async function bundleField(c: Context<OmzEnv>): Promise<Uint8Array> {
  let form: Multipart;
  try {
    form = Multipart.from(c);
  } catch (error) {
    throw invalidInput("bundle", rejectionText(error));
  }
  for (;;) {
    let field;
    try {
      field = await form.nextField();
    } catch (error) {
      throw invalidInput("bundle", rejectionText(error));
    }
    if (field === null) break;
    if (field.name === "bundle" || field.name === "file") {
      try {
        return await field.bytes();
      } catch (error) {
        throw invalidInput("bundle", rejectionText(error));
      }
    }
  }
  throw invalidInput("bundle", "send the archive in a form field named bundle");
}

async function incoming(c: Context<OmzEnv>, state: AppState): Promise<Incoming> {
  // `headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or_default()`.
  const kind = headerStr(c.req.raw.headers, "content-type") ?? "";
  if (kind.startsWith("application/json")) {
    const input = await body(c, RemoteVersionSchema);
    return fromUrl(state, input, c.req.raw.signal);
  }
  let bytes: Uint8Array;
  if (kind.startsWith("multipart/form-data")) {
    bytes = await bundleField(c);
  } else {
    try {
      bytes = await bodyBytes(c);
    } catch (error) {
      throw invalidInput("bundle", rejectionText(error));
    }
  }
  const maxMb = await settings.value(state.db().pool(), settings.MAX_BUNDLE_MB);
  // `Value::as_u64`: a non-negative integer (never a float such as `1.0`), else 1; `saturating_mul(1 << 20)`.
  return fromBundle(await unpack(bytes, maxBundleBytes(maxMb)));
}

/** `max_mb.as_u64().unwrap_or(1).saturating_mul(1 << 20)`, exact. */
export function maxBundleBytes(maxMb: unknown): bigint {
  const bytes = (asU64(maxMb) ?? 1n) * (1n << 20n);
  return bytes > U64_MAX ? U64_MAX : bytes;
}

const U64_MAX = 2n ** 64n - 1n;

/** The plugin with another id that has a version whose federation container is named `$2`, if any. */
const REMOTE_OWNER =
  "SELECT plugin_id FROM omz.platform_plugin_versions WHERE plugin_id <> $1 " +
  "AND COALESCE(manifest->'remote'->>'name', translate(plugin_id, '.-', '__')) = $2 ORDER BY plugin_id LIMIT 1";

/**
 * A warning (0.3.0) when a version of another plugin has the same federation container name.
 * The app and the bundles key their containers by that name, so the two plugins would replace each other in one
 * window. v0.2.5 stored such a version without a word; it is still stored, so the upload answers as before.
 */
async function remoteNameClash(conn: Executor, id: string, name: string): Promise<string | null> {
  const [owner] = await run(() => conn.unsafe(REMOTE_OWNER, [id, name]));
  if (owner === undefined) return null;
  return (
    `the plugin ${String(owner["plugin_id"])} uses the federation name ${name} too, so only one of them loads in a ` +
    `window; set another remote.name in ${MANIFEST_FILE}, build the bundle again and upload it`
  );
}

async function store(conn: Executor, actor: Actor, id: string, input: Incoming): Promise<PluginIngest> {
  const digest = digestOf(input);
  // `count: i64`, exact (core's pool reads `int8` as a `bigint` beyond 2^53), so `r{count + 1}` is too.
  const [counted] = (await run(() =>
    conn.unsafe("SELECT count(*) FROM omz.platform_plugin_versions WHERE plugin_id = $1", [id]),
  )) as unknown as Record<string, unknown>[];
  const count = BigInt((counted?.["count"] as number | bigint | undefined) ?? 0);
  const version = input.manifest.version ?? `r${count + 1n}`;
  if (!isVersion(version)) {
    throw invalidSpec("version", "must match ^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$");
  }
  const clash = await remoteNameClash(conn, id, input.manifest.remote?.name ?? defaultRemoteName(id));
  const source = input.url !== null ? "url" : "upload";
  try {
    await conn.unsafe(
      "INSERT INTO omz.platform_plugin_versions (plugin_id, version, source, url, digest, manifest, created_by) " +
        "VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [id, version, source, input.url, digest, jsonParam(conn, serializeManifest(input.manifest)), actor.person() ?? null],
    );
  } catch (error) {
    if (sqlState(error) === "23505") {
      throw OmzError.conflict("version_exists", `version ${version} exists; give the new one another version`);
    }
    throw OmzError.from(error);
  }
  for (const entry of input.files) {
    await run(() =>
      conn.unsafe(
        "INSERT INTO omz.platform_plugin_files (plugin_id, version, path, content_type, bytes) VALUES ($1, $2, $3, $4, $5)",
        [id, version, entry.path, contentType(entry.path), Buffer.from(entry.bytes)],
      ),
    );
  }
  await run(() =>
    conn.unsafe("UPDATE omz.platform_plugins SET current_version = $2, updated_at = now() WHERE id = $1", [
      id,
      version,
    ]),
  );
  return { version, digest, warnings: clash === null ? [...input.warnings] : [...input.warnings, clash] };
}

/**
 * `POST /api/v1/platform/plugins/{id}/versions` (`platform.plugins.version_add`) accepts a remote entry URL in JSON
 * or a built .zip / .tar.gz bundle. The bundle can use the multipart `bundle` field or the raw body.
 * The new version becomes current. Admin access is required.
 * The route raises the body limit to 200 MiB. `plugins.max_bundle_mb` caps the decoded size.
 */
export async function addVersion(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  actor.require(ADMIN);
  await row(state.db().pool(), id);
  const input = await incoming(c, state);
  const ingest = await transaction(state, async (tx) => {
    const stored = await store(tx, actor, id, input);
    const data = { version: stored.version, digest: stored.digest, files: input.files.length };
    await audit.record(tx, actor, "platform.plugin.version_add", `platform/plugins/${id}`, data);
    return stored;
  });
  return json(c, serializePluginIngest(ingest), 201);
}

function versionCurrent(version: string): OmzError {
  return OmzError.domain(
    409,
    "version_current",
    `version ${version} is the plugin's current version`,
    "Make another version current (platform.plugins.update with current_version), then delete this one.",
  );
}

/**
 * `DELETE /api/v1/platform/plugins/{id}/versions/{version}` (`platform.plugins.version_delete`) deletes one version
 * and its stored files. It returns `409 version_current` if the plugin runs that version now.
 * Admin access is required.
 */
export async function deleteVersion(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const version = pathParam(c, "version");
  actor.require(ADMIN);
  await transaction(state, async (tx) => {
    const found = await run(() =>
      tx.unsafe("SELECT current_version FROM omz.platform_plugins WHERE id = $1 FOR UPDATE", [id]),
    );
    const first = found[0];
    if (first === undefined) throw OmzError.notFound("plugin");
    const current = (first["current_version"] ?? null) as string | null;
    if (current === version) throw versionCurrent(version);
    const gone = await run(() =>
      tx.unsafe("DELETE FROM omz.platform_plugin_versions WHERE plugin_id = $1 AND version = $2", [id, version]),
    );
    if (gone.count === 0) throw OmzError.notFound("plugin version");
    await audit.record(tx, actor, "platform.plugin.version_delete", `platform/plugins/${id}`, { version });
  });
  return c.body(null, 204);
}

/**
 * The stored copy of `path` that `/plugins/<id>/<path>` serves: the current version's,
 * else (0.3.0) the newest other version's that has it.
 * A tab still running an older remote entry asks for that version's chunks by the same URLs.
 * They stay there after an update or a rollback, until that version is deleted.
 */
const FILE =
  "SELECT f.version, v.digest, f.content_type FROM omz.platform_plugin_files f " +
  "JOIN omz.platform_plugin_versions v ON v.plugin_id = f.plugin_id AND v.version = f.version " +
  "WHERE f.plugin_id = $1 AND f.path = $3 ORDER BY f.version = $2 DESC, v.created_at DESC, v.version LIMIT 1";
const BYTES = "SELECT bytes FROM omz.platform_plugin_files WHERE plugin_id = $1 AND version = $2 AND path = $3";

/** `GET /plugins/<id>/<path>`: a file of the plugin's current uploaded version (route `/plugins/:id/:path{.+}`). */
export async function file(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const path = pathParam(c, "path");
  const pool = state.db().pool();
  const plugin = await row(pool, id);
  const viewer = await viewerOf(state, actor, [plugin.audience]);
  if (!visible(actor, viewer, plugin)) throw OmzError.notFound("plugin");
  // A plugin with no current version runs nothing, so it has no files to serve.
  if (plugin.current_version === null) throw OmzError.notFound("file");
  const found = await run(() => pool.unsafe(FILE, [id, plugin.current_version, path]));
  const first = found[0];
  if (first === undefined) throw OmzError.notFound("file");
  const version = first["version"] as string;
  const digest = first["digest"] as string;
  const type = first["content_type"] as string;
  // 0.3.0: an ETag and a 304 for If-None-Match, immutable hashed chunks and gzip (plugins/cache.ts).
  const compress = compressible(type);
  const gzip = compress && acceptsGzip(c.req.raw.headers);
  const headers: Record<string, string> = { "cache-control": cacheControl(path), etag: etagOf(digest, path, gzip) };
  if (compress) headers["vary"] = "accept-encoding";
  if (notModified(c.req.raw.headers, headers["etag"] as string)) return new Response(null, { status: 304, headers });
  const held = await kept([id, version, digest, path], compress, async () => {
    const [stored] = await run(() => pool.unsafe(BYTES, [id, version, path]));
    if (stored === undefined) throw OmzError.notFound("file");
    return new Uint8Array(stored["bytes"] as Uint8Array);
  });
  const sent = gzip ? held.gzip : null;
  if (sent !== null) headers["content-encoding"] = "gzip";
  return new Response(sent ?? held.bytes, { status: 200, headers: { "content-type": type, ...headers } });
}
