//! `services.backup` and `services.restore`: a module's data as a `pg_dump` archive.
//! Archives live under `<data_dir>/backups/<id>/`.
//! An installed service module's data is its schema in the server's database.
//! A built-in engine's is its own database (see `./engines.ts`), unless the engine
//! backs up its data itself through its `OwnBackup`.
//!
//! Handlers follow the shared convention `(c, state) => Promise<Response>` and throw `OmzError`; extractors
//! (`Path`, `Query`, `Bytes`) run in the Rust argument order before `actor.require`, as axum ran them first.
//! Paths are joined as Rust's `PathBuf::join` does (no normalisation), so file names stay exactly as in Rust.

import { lstat, mkdir, readdir, stat, unlink } from "node:fs/promises";

import type { Context } from "hono";
import { Temporal } from "temporal-polyfill";
import { z } from "zod";

import {
  actorOf,
  type AppState,
  audit,
  bodyBytes,
  compareUtf8,
  formatUtc,
  json,
  logger,
  nowTimestamp,
  type OmzEnv,
  OmzError,
  parseInstant,
  pathParam,
  queryParams,
  serde,
  string,
  timestampFromNanos,
} from "../../core/index.ts";
import { serverUrl } from "./database.ts";
import * as engines from "./engines.ts";
import type { Engine, EngineDatabase, OwnBackup } from "./engines.ts";
import { parseSlice } from "./http.ts";
import { exclusive, startIfOn } from "./install.ts";
import { stop as runtimeStop } from "./runtime.ts";
import * as store from "./store.ts";
import type { Row } from "./store.ts";

const ADMIN = "services:admin";
const log = logger("omz_services::backup");
/** How long `pg_dump` or `pg_restore` may run before it is killed (the Rust code set no limit). */
export const TOOL_LIMIT_MS = 4 * 60 * 60 * 1000;

/** A backup file of a module. */
export interface Backup {
  /** Module id. */
  id: string;
  /** The file name under `<data_dir>/backups/<id>/`, which `services.restore` takes. */
  file: string;
  bytes: number;
  created_at: string;
}

/** Every kept backup, newest first; there is only ever one page. */
export interface BackupList {
  items: Backup[];
  next_cursor: string | null;
}

/** Which module's backups to list: `ListQuery { module: Option<String> }` (`Query<ListQuery>`). */
export const LIST_QUERY = serde(z.object({ module: string().nullish() }), { name: "ListQuery" });

/** Which backup to restore: `RestoreBody { file: String }`, a file name `services.backup` answered. */
export const RESTORE_BODY = serde(z.object({ file: string() }), { name: "RestoreBody" });

/** What a restore put back. */
export interface Restored {
  id: string;
  file: string;
  finished_at: string;
}

/** Where a module keeps its data, and how to stop and start what uses it. */
type Holder = { kind: "engine"; engine: Engine; database: EngineDatabase } | { kind: "schema"; row: Row };

/** Who writes and reads a module's backups. */
type Keeper =
  /** An engine that backs up its own data. */
  | { kind: "own"; own: OwnBackup }
  /** `pg_dump` and `pg_restore`, on the data the holder names. */
  | { kind: "postgres"; holder: Holder };

function serializeBackup(made: Backup): Record<string, unknown> {
  return { id: made.id, file: made.file, bytes: made.bytes, created_at: made.created_at };
}

/** POST /api/v1/services/{id}/backups (`services.backup`): back up a module's data (admin); 201 with the file. */
export async function backup(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  actorOf(c).require(ADMIN);
  const made = await finish(() => create(state, id));
  return json(c, serializeBackup(made), 201);
}

/** POST /api/v1/services/{id}/restore (`services.restore`): replace a module's data with a backup (admin). */
export async function restore(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const id = pathParam(c, "id");
  const bytes = await bodyBytes(c);
  actorOf(c).require(ADMIN);
  const parsed = parseSlice(bytes, RESTORE_BODY);
  if (!parsed.ok) {
    throw OmzError.badRequest("invalid_body", `send {"file": "<name services.backup answered>"}: ${parsed.error}`);
  }
  const wanted = parsed.value;
  // A restore stops and starts the module, so it waits for any other change of the module, as those wait for it.
  const restored = await finish(() => exclusive(id, () => putBack(state, id, wanted.file)));
  return json(c, { id: restored.id, file: restored.file, finished_at: restored.finished_at });
}

/** GET /api/v1/services/backups?module= (`services.backups_list`): kept backups, newest first (admin). */
export async function backupsList(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const query = queryParams(c, LIST_QUERY);
  actorOf(c).require(ADMIN);
  const root = joinPath(state.config().dataDir, "backups");
  const ids = query.module == null ? [...new Set([...(await moduleDirs(root)), ...(await elsewhere(state))])] : [query.module];
  const items: Backup[] = [];
  for (const id of ids.filter(isId)) {
    items.push(...(await kept(await dirOf(state, id), id)));
  }
  items.sort((a, b) => {
    const at = compareInstants(b.created_at, a.created_at);
    return at !== 0 ? at : compareUtf8(a.file, b.file);
  });
  const page: BackupList = { items, next_cursor: null };
  return json(c, { items: page.items.map(serializeBackup), next_cursor: page.next_cursor });
}

/** DELETE /api/v1/services/{id}/backups/{file} (`services.backup_delete`): delete a backup (admin); 204. */
export async function backupDelete(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  const actor = actorOf(c);
  const id = pathParam(c, "id");
  const file = pathParam(c, "file");
  actor.require(ADMIN);
  const path = await existing(state, id, file);
  try {
    await unlink(path);
  } catch (error) {
    throw OmzError.domain(
      500,
      "backup_failed",
      `cannot delete ${file}: ${ioText(error)}`,
      "Check that the server may write to its data directory.",
    );
  }
  log.info("backup deleted", { module: id, file });
  await audit.record(state.db().pool(), actor, "services.backup_deleted", `services:${id}`, { file });
  return c.body(null, 204);
}

/** The directories under `root`, one per module that has backups. */
async function moduleDirs(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(root, { encoding: "buffer" });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw unreadable(error);
  }
  const ids: string[] = [];
  for (const raw of entries) {
    const name = utf8(raw);
    if (name === null) continue;
    // `DirEntry::file_type` does not follow symbolic links.
    const isDir = await lstat(joinPath(root, name)).then(
      (meta) => meta.isDirectory(),
      () => false,
    );
    if (isDir) ids.push(name);
  }
  return ids;
}

/** The backups of `id` in `dir`. */
async function kept(dir: string, id: string): Promise<Backup[]> {
  let entries;
  try {
    entries = await readdir(dir, { encoding: "buffer" });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw unreadable(error);
  }
  const found: Backup[] = [];
  for (const raw of entries) {
    const file = utf8(raw);
    if (file === null) continue;
    let meta;
    try {
      meta = await lstat(joinPath(dir, file), { bigint: true });
    } catch {
      continue;
    }
    if (!meta.isFile() || !isBackupOf(id, file)) continue;
    const createdAt = madeAt(id, file) ?? timestampFromNanos(meta.mtimeNs);
    found.push({ id, bytes: Number(meta.size), file, created_at: createdAt });
  }
  return found;
}

/** When `services.backup` made `file`, read from its name (chrono's `%Y%m%dT%H%M%S%3fZ`). */
export function madeAt(id: string, file: string): string | null {
  if (!file.startsWith(id)) return null;
  const rest = file.slice(id.length);
  if (!rest.startsWith("-") || !rest.endsWith(".dump") || rest.length < 6) return null;
  return parseStamp(rest.slice(1, -".dump".length));
}

/** Whether `id` can name a module: lower case letters, digits and `_`, starting with a letter. */
export function isId(id: string): boolean {
  const bytes = Buffer.byteLength(id, "utf8");
  return bytes >= 2 && bytes <= 31 && /^[a-z]/.test(id) && /^[a-z0-9_]*$/.test(id);
}

function unreadable(error: unknown): OmzError {
  return OmzError.domain(
    500,
    "backup_failed",
    `cannot read the backups: ${ioText(error)}`,
    "Check that the server may read its data directory.",
  );
}

/** Runs `work` to its end even when the caller goes away, since stopping halfway leaves a module down. */
async function finish<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const mapped = OmzError.from(error);
    if (mapped.kind !== "internal") throw mapped;
    throw OmzError.domain(
      500,
      "backup_failed",
      `the backup or restore stopped: ${error instanceof Error ? error.message : String(error)}`,
      "Check the server log, then services.get or the module's status.",
    );
  }
}

/** Where the backups of `id` go: `<data_dir>/backups/<id>`, or the directory an engine's own backup names. */
async function dirOf(state: AppState, id: string): Promise<string> {
  const engine = engines.find(id);
  const own = engine === null ? null : engines.engineOwnBackup(engine);
  const custom = own?.dir === undefined ? null : await own.dir(state);
  return custom ?? backupDir(state.config().dataDir, id);
}

/** The engines whose backups go to a directory of their own. */
async function elsewhere(state: AppState): Promise<string[]> {
  const ids: string[] = [];
  for (const engine of engines.all()) {
    const own = engines.engineOwnBackup(engine);
    if (own?.dir !== undefined && (await own.dir(state)) !== null) ids.push(engine.id());
  }
  return ids;
}

async function keeper(state: AppState, id: string): Promise<Keeper> {
  const engine = engines.find(id);
  const own = engine === null ? null : engines.engineOwnBackup(engine);
  if (own !== null) return { kind: "own", own };
  return { kind: "postgres", holder: await holder(state, id) };
}

async function holder(state: AppState, id: string): Promise<Holder> {
  const engine = engines.find(id);
  if (engine !== null) {
    const database = await engines.engineDatabase(state, id);
    if (database === null) throw OmzError.notFound("engine database");
    return { kind: "engine", engine, database };
  }
  const row = await store.get(state.db().pool(), id);
  if (row.manifest.database !== true) {
    throw OmzError.badRequest("no_module_data", `${id} keeps no data in the server's database`);
  }
  return { kind: "schema", row };
}

/** The connection string and the arguments that pick the module's data out of it. */
function source(state: AppState, id: string, held: Holder): { url: URL; options: string[] } {
  const server = serverUrl(state);
  if (held.kind === "engine") {
    const url = engines.engineDatabaseUrl(held.database, server);
    if (url === null) throw noUrl(id);
    return { url, options: ["--no-owner"] };
  }
  return { url: forLibpq(server), options: [`--schema=${id}`, "--no-owner"] };
}

/** `<data_dir>/backups/<id>`. */
export function backupDir(dataDir: string, id: string): string {
  return joinPath(joinPath(dataDir, "backups"), id);
}

/** `<id>-<%Y%m%dT%H%M%S%3fZ>.dump` for the chrono timestamp text `at`. */
export function fileName(id: string, at: string): string {
  const match = /^([+-]?\d+)-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/.exec(at);
  if (match === null) throw new Error(`not a chrono timestamp: ${at}`);
  const [, year = "", month, day, hour, minute, second, fraction = ""] = match;
  const millis = `${fraction}000`.slice(0, 3);
  return `${id}-${year}${month}${day}T${hour}${minute}${second}${millis}Z.dump`;
}

/** Whether `file` is a plain file name of a backup of `id`, with no directory in it. */
export function isBackupOf(id: string, file: string): boolean {
  const plain = file !== "" && file !== "." && file !== ".." && !file.includes("/");
  if (!plain || !file.startsWith(id)) return false;
  const rest = file.slice(id.length);
  if (!rest.startsWith("-")) return false;
  const tail = rest.slice(1);
  if (!tail.endsWith(".dump")) return false;
  const stamp = tail.slice(0, -".dump".length);
  return stamp !== "" && !stamp.includes("..");
}

async function create(state: AppState, id: string): Promise<Backup> {
  const keep = await keeper(state, id);
  const dir = await dirOf(state, id);
  try {
    await mkdir(dir, { recursive: true });
  } catch (error) {
    throw failed(error);
  }
  const createdAt = nowTimestamp();
  const file = fileName(id, createdAt);
  const path = joinPath(dir, file);
  if (keep.kind === "own") await keep.own.backup(state, path);
  else await dump(state, id, keep.holder, path);
  let bytes: number;
  try {
    bytes = Number((await stat(path, { bigint: true })).size);
  } catch (error) {
    throw failed(error);
  }
  log.info("backed up", { module: id, file, bytes });
  return { id, file, bytes, created_at: createdAt };
}

async function dump(state: AppState, id: string, held: Holder, path: string): Promise<void> {
  const { url, options } = source(state, id, held);
  const args = ["--format=custom", `--file=${path}`, ...options];
  await runTool("pg_dump", url, args);
}

async function putBack(state: AppState, id: string, file: string): Promise<Restored> {
  const path = await existing(state, id, file);
  const keep = await keeper(state, id);
  if (keep.kind === "own") await keep.own.restore(state, path);
  else await load(state, id, keep.holder, path);
  log.info("restored", { module: id, file });
  return { id, file, finished_at: nowTimestamp() };
}

/** The path of the backup `file` of `id`, which must be one `services.backup` made. */
export async function existing(state: AppState, id: string, file: string): Promise<string> {
  if (!isId(id) || !isBackupOf(id, file)) {
    throw OmzError.field("invalid_backup", "file", `${file} is not the name of a backup of ${id}`);
  }
  const path = joinPath(await dirOf(state, id), file);
  let exists: boolean;
  try {
    await stat(path);
    exists = true;
  } catch {
    exists = false;
  }
  if (!exists) throw OmzError.notFound("backup");
  return path;
}

/** Restores the archive at `path` over the data `held` names, with what uses it stopped meanwhile. */
async function load(state: AppState, id: string, held: Holder, path: string): Promise<void> {
  const { url, options } = source(state, id, held);
  const args = ["--clean", "--if-exists", "--single-transaction", "--exit-on-error", ...options];
  if (held.kind === "schema" && held.row.db_role != null) {
    args.push(`--role=${held.row.db_role}`);
  }
  args.push(path);
  await stop(state, held);
  const restored = await settle(runTool("pg_restore", url, args));
  const started = await settle(start(state, held));
  if (!restored.ok) throw restored.error;
  if (!started.ok) throw started.error;
}

async function settle(work: Promise<void>): Promise<{ ok: true } | { ok: false; error: unknown }> {
  try {
    await work;
    return { ok: true };
  } catch (error) {
    return { ok: false, error };
  }
}

async function stop(state: AppState, held: Holder): Promise<void> {
  if (held.kind === "engine") await held.engine.stop(state);
  else await runtimeStop(state, held.row.manifest, store.rowPort(held.row));
}

/** Starts what uses the data again: the engine, or a module that is on, whose status then follows its health. */
async function start(state: AppState, held: Holder): Promise<void> {
  if (held.kind === "engine") await held.engine.start(state);
  else await startIfOn(state, held.row);
}

/** `url` with only the parameters libpq knows: `sslmode`, not the pool's own settings. */
export function forLibpq(url: URL): URL {
  const tls = [...url.searchParams].filter(([key]) => key === "sslmode");
  const out = new URL(url.href);
  out.search = "";
  for (const [key, value] of tls) out.searchParams.append(key, value);
  return out;
}

/** The connection string without its password, which goes in `PGPASSWORD` instead of the command line. */
export function splitPassword(url: URL): { bare: URL; password: string | null } {
  // Matches `percent_decode_str(..).decode_utf8_lossy()` for each run of `%XX` escapes.
  // An invalid UTF-8 run stays as written; Rust would put U+FFFD there.
  // Other text stays unchanged, including `%` not followed by two hex digits.
  const password =
    url.password === ""
      ? null
      : url.password.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
          try {
            return decodeURIComponent(run);
          } catch {
            return run;
          }
        });
  const bare = new URL(url.href);
  bare.password = "";
  return { bare, password };
}

/**
 * Runs `pg_dump` or `pg_restore` against `url` and fails with what it wrote when it exits non-zero.
 * Never interactive: no stdin, `--no-password`, `PGCONNECT_TIMEOUT` 10 s unless set; killed after [`TOOL_LIMIT_MS`].
 */
async function runTool(program: string, url: URL, args: string[]): Promise<void> {
  const { bare, password } = splitPassword(url);
  const env: Record<string, string | undefined> = { ...process.env };
  env["PGCONNECT_TIMEOUT"] ??= "10";
  if (password !== null) env["PGPASSWORD"] = password;
  let child;
  try {
    child = Bun.spawn([program, `--dbname=${bare.href}`, "--no-password", ...args], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "pipe",
      env,
      timeout: TOOL_LIMIT_MS,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    throw OmzError.domain(
      503,
      "backup_tool_missing",
      `cannot run ${program}: ${ioText(error)}`,
      "Install the PostgreSQL client tools (pg_dump and pg_restore) of the database's major version or newer.",
    );
  }
  const [stderr, code] = await Promise.all([new Response(child.stderr).arrayBuffer(), child.exited]);
  if (code === 0 && child.signalCode === null) return;
  const text = new TextDecoder("utf-8").decode(stderr).trim();
  const status = child.signalCode === null ? `exit status: ${code}` : `signal: ${child.signalCode}`;
  log.warn("backup tool failed", { program, status, text });
  throw OmzError.domain(
    500,
    "backup_failed",
    `${program} failed: ${text}`,
    "A version mismatch needs PostgreSQL client tools of the database's major version or newer.",
  );
}

function noUrl(id: string): OmzError {
  return OmzError.domain(
    500,
    "backup_failed",
    `no connection string for the database of ${id}`,
    "The server's database URL needs a host.",
  );
}

function failed(error: unknown): OmzError {
  return OmzError.domain(
    500,
    "backup_failed",
    `cannot write the backup: ${ioText(error)}`,
    "Check that the server may write to its data directory.",
  );
}

/** `PathBuf::join`: an absolute `part` replaces `base`, otherwise one `/` between them. */
function joinPath(base: string, part: string): string {
  if (part.startsWith("/")) return part;
  if (base === "") return part;
  return base.endsWith("/") ? `${base}${part}` : `${base}/${part}`;
}

function utf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "ENOENT";
}

/** The runtime's message for a failed file operation (library wording; Rust printed `io::Error`'s text). */
function ioText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// chrono timestamps (Temporal through core)

const SECOND = 1_000_000_000n;
/** Rust's `White_Space`, which chrono skips before each number (JS `\s` differs: it has U+FEFF, lacks U+0085). */
const WS = String.raw`[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*`;
/** A chrono number: white space, then 1..width digits read greedily and never given back (`(?=(…))\N` is atomic). */
const num = (group: number, width: number) => `${WS}(?=(\\d{1,${width}}))\\${group}`;
/** `%Y%m%dT%H%M%S%3fZ` as chrono reads it: a signed year takes every digit, `%3f` exactly three. */
const STAMP = new RegExp(
  String.raw`^${WS}(?:([+-])(?=(\d+))\2|(?=(\d{1,4}))\3)${num(4, 2)}${num(5, 2)}T${num(6, 2)}${num(7, 2)}${num(8, 2)}(\d{3})Z$`,
);

/**
 * `NaiveDateTime::parse_from_str(stamp, "%Y%m%dT%H%M%S%3fZ")` followed by `.and_utc()` matches chrono's serde text.
 * That text looks like `2026-12-16T09:30:05Z`, with three fraction digits when nonzero. A leap second stays `:60`.
 * The regex above reads chrono's grammar. `Temporal` checks the calendar and clock.
 */
function parseStamp(stamp: string): string | null {
  const m = STAMP.exec(stamp);
  if (m === null) return null;
  const year = Number(m[2] ?? m[3]) * (m[1] === "-" ? -1 : 1);
  const [month, day, hour, minute, second] = m.slice(4, 9).map(Number) as [number, number, number, number, number];
  if (year < -262_143 || year > 262_142) return null;
  const leap = second === 60;
  try {
    const fields = { year, month, day, hour, minute, second: leap ? 59 : second, millisecond: Number(m[9]) };
    const ns = Temporal.PlainDateTime.from(fields, { overflow: "reject" }).toZonedDateTime("UTC").epochNanoseconds;
    return formatUtc(leap ? ns + SECOND : ns, leap);
  } catch {
    return null;
  }
}

/**
 * Sorts timestamp texts by chrono's `DateTime<Utc>::cmp`, newest first.
 * Comparison uses seconds, then nanoseconds.
 * A leap second (`:60`) is its `:59` plus one second of nanoseconds, so it sorts before the next second.
 * Any chrono year works through core's `parseInstant`; a file name may hold one beyond `timestampNanos`' i64 range.
 */
export function compareInstants(a: string, b: string): number {
  const [x, xf] = chronoKey(a);
  const [y, yf] = chronoKey(b);
  return x !== y ? (x < y ? -1 : 1) : xf !== yf ? (xf < yf ? -1 : 1) : 0;
}

/** chrono's `(seconds, nanoseconds)` of a timestamp text, nanoseconds above 999,999,999 in a leap second. */
function chronoKey(text: string): [bigint, bigint] {
  const { ns, leap } = parseInstant(text);
  const at = leap ? ns - SECOND : ns;
  const secs = at / SECOND - (at % SECOND < 0n ? 1n : 0n);
  return [secs, ns - secs * SECOND];
}
