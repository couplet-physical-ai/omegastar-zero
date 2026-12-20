//! Test helpers create a disposable database beside `OMZ_TEST_DATABASE_URL` and build state with selected modules.
//! They expose module routes behind authentication and error handling for `app.request()`.

import { heapStats } from "bun:jsc";

import { Hono, type MiddlewareHandler } from "hono";
import postgres from "postgres";

import { compose, routeTree, takePeer } from "../server/compose.ts";
import { jsonRejections } from "../server/rejections.ts";

import { Actor } from "./actor.ts";
import { type Authenticator, setupAuthenticator } from "./auth.ts";
import { Config } from "./config.ts";
import { Db } from "./db.ts";
import { OmzError } from "./error.ts";
import type { OmzEnv } from "./hono.ts";
import { uuidSimple, newId } from "./ids.ts";
import type { ModuleSpec } from "./module.ts";
import { emptyOpenApi } from "./openapi.ts";
import { AppState } from "./state.ts";

/// Ends sessions matching `where`, with `$1` bound to `value`, when the test role may terminate them.
/// Targets its own sessions and member-role sessions such as [`TempRole`]. It waits up to 5 seconds for exit.
/// Autovacuum workers have no role. `DROP DATABASE` signals them.
async function endSessions(admin: postgres.Sql, where: string, value: string): Promise<void> {
  await admin.unsafe(
    "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity " +
      `WHERE ${where} AND pid <> pg_backend_pid() AND pg_has_role(current_user, usesysid, 'USAGE')`,
    [value],
  );
}

/// True when the run is a release gate (`OMZ_GATE=1`): a test may not skip there for a missing live system.
export function inGate(): boolean {
  return process.env["OMZ_GATE"] === "1";
}

/// Notes a skipped test on stderr and returns, or fails it under [`inGate`]: a skip is not a pass in the gate.
export function skipOrFail(reason: string): void {
  if (inGate()) throw new Error(`OMZ_GATE=1 and the test would skip: ${reason}`);
  process.stderr.write(`skipped: ${reason}\n`);
}

/// Options of [`TempDb.create`].
export interface TempDbOptions {
  /// The template database (see [`TempDb.create`]).
  template?: string | null;
  /// `ENCODING`, e.g. `SQL_ASCII` (with `template: "template0"`).
  encoding?: string;
  /// `LC_COLLATE`, e.g. `C`.
  lcCollate?: string;
  /// `LC_CTYPE`, e.g. `C`.
  lcCtype?: string;
  /// The owner: a [`TempRole`]'s name. Drop the database before the role.
  owner?: string;
  /// An exact database name instead of `omz_t_<id>`. Rust tests use fixed names.
  /// The name must be plain; creation fails when a database of that name already exists.
  name?: string;
}

/// Refuses a setting value with anything but plain characters.
function plainSetting(option: string, value: string | undefined): void {
  if (value !== undefined && !/^[A-Za-z0-9_.@-]+$/.test(value)) {
    throw new Error(`TempDb: ${option} must be a plain setting value, got ${JSON.stringify(value)}`);
  }
}

const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

/// A run's tag: `r` and 16 hex digits, made by the test runner (`build/test.ts`) with [`newRunTag`].
/// No other database name on a shared server starts with `omz_t_r<16 hex>_`, and the runner also marks each
/// database it may drop ([`RUN_NOTE`]).
const RUN_TAG = /^r[0-9a-f]{16}$/;

/// A new run tag.
export function newRunTag(): string {
  return `r${Buffer.from(crypto.getRandomValues(new Uint8Array(8))).toString("hex")}`;
}

/// The run's tag (`OMZ_TEST_RUN`), or "" outside a run.
function runTag(): string {
  const run = process.env["OMZ_TEST_RUN"];
  return run !== undefined && RUN_TAG.test(run) ? run : "";
}

/// The comment a run's database carries. Only databases with their run's comment are ever dropped by run.
const RUN_NOTE = (run: string): string => `omz test run ${run}`;

/// Marks database `name` as one of run `run`'s. The text is checked plain, as DDL takes no bind parameters.
async function markRun(admin: postgres.Sql, run: string, name: string): Promise<void> {
  if (!RUN_TAG.test(run) || !PLAIN_NAME.test(name)) throw new Error(`TempDb: not a run database: ${name}`);
  await admin.unsafe(`COMMENT ON DATABASE "${name}" IS '${RUN_NOTE(run)}'`);
}

/// The test file that is creating a database, as a short plain name ("unknown" when the stack shows none).
function callerFile(): string {
  const at = /([A-Za-z0-9_.-]+)\.test\.[cm]?[jt]sx?/.exec(new Error().stack ?? "");
  const file = (at?.[1] ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 20);
  return file === "" ? "unknown" : file;
}

/// A new `TempDb` name. Inside a run it is `omz_t_<run>_<file>_<id>`.
/// The runner drops what a test killed by its timeout left behind, and a leftover names the file that made it.
function tempName(): string {
  const id = uuidSimple(newId());
  const run = runTag();
  return run === "" ? `omz_t_${id}` : `omz_t_${run}_${callerFile()}_${id.slice(16)}`;
}

/// The names [`tempName`] and [`graveName`] give inside a run: `omz_t_<run>_<file>_<16 hex>`, `<file>` maybe empty.
/// A database a test named itself, such as `omz_t_fixed_…` or `omz_t_tasks_…`, never matches.
const RUN_NAME = "^omz_t_r[0-9a-f]{16}_[a-z0-9_]*_[0-9a-f]{16}$";

/// The databases of run `run`: named as [`RUN_NAME`] and marked with the run's comment.
async function runDatabases(admin: postgres.Sql, run: string): Promise<string[]> {
  const rows = await admin`
    SELECT datname FROM pg_database
    WHERE starts_with(datname, ${`omz_t_${run}_`}) AND datname ~ ${RUN_NAME}
      AND shobj_description(oid, 'pg_database') = ${RUN_NOTE(run)}`;
  return rows.map((row) => String(row["datname"]));
}

/// Drops every database of test run `run` ([`runDatabases`]), ending their sessions first, 16 at a time.
/// Every DROP DATABASE waits for a checkpoint of the whole cluster; drops at the same time share one.
/// The runner calls it after a run, outside every test's time. Returns the names it dropped.
export async function dropRun(run: string): Promise<string[]> {
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (base === undefined || base === "" || !RUN_TAG.test(run)) return [];
  const admin = postgres(base, { max: 16, onnotice: () => {}, connect_timeout: 10 });
  try {
    const names = await runDatabases(admin, run);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (let at = next++; at < names.length; at = next++) {
        const name = names[at] as string;
        await endSessions(admin, "datname = $1", name).catch(() => {});
        await admin`DROP DATABASE IF EXISTS ${admin(name)}`.catch(() => {});
      }
    };
    await Promise.all(Array.from({ length: Math.min(16, names.length) }, worker));
    return names;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/// Inside a run, the name a dropped database takes until the runner drops it: `omz_t_<run>__<id>`.
/// The empty file part tells it from a database its test never dropped.
function graveName(run: string): string {
  return `omz_t_${run}__${uuidSimple(newId()).slice(16)}`;
}

/// Inside run `run`, puts database `name` out of the way once its sessions have ended.
/// DROP DATABASE would wait for a checkpoint of the whole cluster, so the database is renamed instead.
/// The admin becomes its owner. It takes a grave name and the run's comment.
/// Returns the grave name (null: no such database).
async function bury(admin: postgres.Sql, run: string, name: string): Promise<string | null> {
  const grave = graveName(run);
  try {
    await admin`ALTER DATABASE ${admin(name)} OWNER TO CURRENT_USER`;
    await admin`ALTER DATABASE ${admin(name)} RENAME TO ${admin(grave)}`;
  } catch (error) {
    if ((error as { code?: string }).code === "3D000") return null;
    throw error;
  }
  await markRun(admin, run, grave);
  return grave;
}

/// The first key of a run's advisory lock ([`holdRun`]), "omzt"; the second is the hash of the run's tag.
const RUN_LOCK_KEY = 0x6f_6d_7a_74;

/// Marks run `run` alive for as long as the returned connection stays open (the runner holds it for the run).
export async function holdRun(run: string): Promise<postgres.Sql | null> {
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (base === undefined || base === "") return null;
  const conn = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10, idle_timeout: 0 });
  await conn`SELECT pg_advisory_lock(${RUN_LOCK_KEY}, hashtext(${run}))`;
  return conn;
}

/// Drops the databases of earlier runs that ended without dropping them because their runner died.
/// A run counts as dead when no one holds its lock ([`holdRun`]). Returns the names it dropped.
/// With `dryRun` it drops nothing and returns what it would drop.
export async function dropDeadRuns(dryRun = false): Promise<string[]> {
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (base === undefined || base === "") return [];
  const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
  const dropped: string[] = [];
  try {
    // Only names of the runner's format whose comment names the same run.
    const rows = await admin`
      SELECT DISTINCT substring(datname FROM '^omz_t_(r[0-9a-f]{16})_') AS run FROM pg_database
      WHERE datname ~ ${RUN_NAME}
        AND shobj_description(oid, 'pg_database') = 'omz test run ' || substring(datname FROM '^omz_t_(r[0-9a-f]{16})_')`;
    for (const row of rows) {
      const run = String(row["run"]);
      if (dryRun) {
        // A dry run only reads pg_locks: taking the lock for a moment would hide this run from a sweep at the same time.
        const [lock] = await admin`
          SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 2
            AND classid = ${RUN_LOCK_KEY}::int4::oid AND objid = hashtext(${run})::oid) AS held`;
        if (lock?.["held"] !== true) dropped.push(...(await runDatabases(admin, run)));
        continue;
      }
      const [got] = await admin`SELECT pg_try_advisory_lock(${RUN_LOCK_KEY}, hashtext(${run})) AS free`;
      if (got?.["free"] !== true) continue;
      try {
        dropped.push(...(await dropRun(run)));
      } finally {
        await admin`SELECT pg_advisory_unlock(${RUN_LOCK_KEY}, hashtext(${run}))`;
      }
    }
    return dropped;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/// Whether the test server syncs every file to disk at a checkpoint (`fsync`), or null without a database.
/// A run creates hundreds of databases, and with `fsync` on a checkpoint then syncs tens of thousands of files.
/// That took 30 to 137 s on PostgreSQL 16, and a test whose own code drops a database waits for it.
export async function syncsToDisk(): Promise<boolean | null> {
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (base === undefined || base === "") return null;
  const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
  try {
    const [row] = await admin`SELECT current_setting('fsync') AS fsync`;
    return row?.["fsync"] !== "off";
  } catch {
    return null;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/// Checkpoints the server ran on request so far; a DROP DATABASE requests one.
/// PostgreSQL 17+ counts them in `pg_stat_checkpointer`, earlier versions in `pg_stat_bgwriter`.
export async function requestedCheckpoints(): Promise<number | null> {
  const base = process.env["OMZ_TEST_DATABASE_URL"];
  if (base === undefined || base === "") return null;
  const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
  try {
    const [version] = await admin`SELECT current_setting('server_version_num')::int AS n`;
    const [row] =
      Number(version?.["n"]) >= 170_000
        ? await admin`SELECT num_requested AS n FROM pg_stat_checkpointer`
        : await admin`SELECT checkpoints_req AS n FROM pg_stat_bgwriter`;
    return Number(row?.["n"]);
  } catch {
    return null;
  } finally {
    await admin.end({ timeout: 5 });
  }
}

/// A database of its own for one test, created next to `OMZ_TEST_DATABASE_URL` and dropped by [`TempDb.drop`].
export class TempDb {
  private constructor(
    private readonly admin: postgres.Sql,
    readonly name: string,
    readonly url: string,
  ) {}

  /// Returns `null` when `OMZ_TEST_DATABASE_URL` is unset. The helper writes a skip note to stderr.
  /// For `template`, `undefined` uses `OMZ_TEST_DB_TEMPLATE` when set.
  /// A template may hold extensions such as pgvector owned by the test role.
  /// `null` creates from the server's default template. A name selects the named template.
  static async create(options: TempDbOptions = {}): Promise<TempDb | null> {
    const base = process.env["OMZ_TEST_DATABASE_URL"];
    if (base === undefined || base === "") {
      process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
      return null;
    }
    const fromEnv = process.env["OMZ_TEST_DB_TEMPLATE"];
    const template = options.template === undefined ? (fromEnv === "" ? undefined : fromEnv) : options.template;
    if (typeof template === "string" && !PLAIN_NAME.test(template)) {
      throw new Error(`TempDb: the template must be a plain database name, got ${JSON.stringify(template)}`);
    }
    if (options.name !== undefined && !PLAIN_NAME.test(options.name)) {
      throw new Error(`TempDb: the name must be a plain database name, got ${JSON.stringify(options.name)}`);
    }
    if (options.owner !== undefined && !PLAIN_NAME.test(options.owner)) {
      throw new Error(`TempDb: the owner must be a plain role name, got ${JSON.stringify(options.owner)}`);
    }
    plainSetting("encoding", options.encoding);
    plainSetting("lcCollate", options.lcCollate);
    plainSetting("lcCtype", options.lcCtype);
    const name = options.name ?? tempName();
    const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    // DDL takes no bind parameters: postgres.js quotes every name with `admin(name)`. PostgreSQL takes a quoted
    // name for a setting value as it takes a string (`ENCODING "SQL_ASCII"`).
    const { owner, encoding, lcCollate, lcCtype } = options;
    const clauses = [
      owner === undefined ? admin`` : admin` OWNER ${admin(owner)}`,
      typeof template === "string" ? admin` TEMPLATE ${admin(template)}` : admin``,
      encoding === undefined ? admin`` : admin` ENCODING ${admin(encoding)}`,
      lcCollate === undefined ? admin`` : admin` LC_COLLATE ${admin(lcCollate)}`,
      lcCtype === undefined ? admin`` : admin` LC_CTYPE ${admin(lcCtype)}`,
    ] as const;
    try {
      // An existing database of that name is an error (42P04), never reused.
      // PostgreSQL 15+ copies with STRATEGY WAL_LOG by default, which forces no checkpoint (FILE_COPY forces two).
      await admin`CREATE DATABASE ${admin(name)}${clauses[0]}${clauses[1]}${clauses[2]}${clauses[3]}${clauses[4]}`;
      const run = runTag();
      if (run !== "" && options.name === undefined) await markRun(admin, run, name);
    } catch (error) {
      await admin.end({ timeout: 5 });
      throw error;
    }
    const url = new URL(base);
    url.pathname = `/${name}`;
    return new TempDb(admin, name, url.toString());
  }

  /// Connects a [`Db`] to this database.
  connect(): Promise<Db> {
    return Db.connect(this.url);
  }

  /// End the test role's sessions first.
  /// Plain `DROP DATABASE` signals autovacuum workers and waits for them to exit.
  /// `WITH (FORCE)` requires superuser or `pg_signal_backend` membership to terminate autovacuum workers.
  /// Retry for several seconds while terminated sessions exit.
  async drop(): Promise<void> {
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await endSessions(this.admin, "datname = $1", this.name);
          // Every DROP DATABASE waits for a checkpoint of the whole cluster, seconds under load.
          // Inside a run the database is renamed now and the runner drops it with the others after the last test.
          const run = runTag();
          if (run !== "") {
            await bury(this.admin, run, this.name);
            return;
          }
          await this.admin`DROP DATABASE IF EXISTS ${this.admin(this.name)}`;
          return;
        } catch (error) {
          if (attempt >= 50) throw error;
          await Bun.sleep(100);
        }
      }
    } finally {
      await this.admin.end({ timeout: 5 });
    }
  }
}

/// A module spec with no routes, migrations or operations, for tests.
export function spec(id: string, defaultEnabled: boolean): ModuleSpec {
  return {
    id,
    name: id,
    defaultEnabled,
    migrations: null,
    routes: () => new Hono<OmzEnv>(),
    openapi: emptyOpenApi,
  };
}

/// `AppState::new(config, specs, authenticator)` with test defaults.
export function testState(
  specs: ModuleSpec[],
  options: { config?: Config; authenticator?: Authenticator } = {},
): AppState {
  return new AppState(options.config ?? Config.default(), specs, options.authenticator ?? setupAuthenticator);
}

/// The JS heap in bytes after pending callbacks ran and a full collection.
async function settledHeap(): Promise<number> {
  await Bun.sleep(20);
  Bun.gc(true);
  await Bun.sleep(0);
  Bun.gc(true);
  return heapStats().heapSize;
}

/// Bytes of JS heap that each call of `work` keeps: the slope of the heap over `count` calls.
/// `warm` calls fill pools and caches first.
/// The heap is read after a full collection at `count / 2` calls and again at `count`.
/// One-time costs fall in the first half, so the difference shows only what each call keeps.
/// A request whose objects stay reachable keeps kilobytes; one that keeps nothing measures a few bytes either way.
export async function heapPerCall(work: (i: number) => Promise<unknown>, count: number, warm = Math.ceil(count / 4)): Promise<number> {
  const half = Math.floor(count / 2);
  for (let i = 0; i < warm + half; i += 1) await work(i);
  const before = await settledHeap();
  for (let i = warm + half; i < warm + count; i += 1) await work(i);
  return ((await settledHeap()) - before) / (count - half);
}

/// What each call of some work kept on the JS heap.
export interface KeptPerCall {
  /// Bytes of JS objects per call.
  bytes: number;
  /// Objects of one type each call added, for the type that grew most, leaving out the JIT's own.
  objects: number;
  /// That type.
  type: string;
}

/// The bytes of JS objects and the count of each object type.
interface Objects {
  bytes: number;
  counts: Record<string, number>;
}

/// The bytes of JS objects and the count of each object type, after the callbacks a full collection starts ran and a second one.
/// The bytes leave out memory that objects hold outside the heap, which also holds the code the JIT compiles.
/// A kept object still shows in the count of its type, with whatever it holds outside the heap.
async function collectedObjects(): Promise<Objects> {
  await Bun.sleep(20);
  Bun.gc(true);
  await Bun.sleep(0);
  Bun.gc(true);
  const stats = heapStats();
  return { bytes: stats.heapSize - stats.extraMemorySize, counts: { ...stats.objectTypeCounts } };
}

/// Objects of one type that a reading itself may add or free: the next reading differs by up to this when nothing runs.
const READING_JITTER = 2;

/// Whether two readings count the same objects of every type but the JIT's own, give or take [`READING_JITTER`].
function sameCounts(a: Record<string, number>, b: Record<string, number>): boolean {
  const names = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...names].every((name) => COMPILED.test(name) || Math.abs((a[name] ?? 0) - (b[name] ?? 0)) <= READING_JITTER);
}

/// Readings [`settledObjects`] takes at most.
const SETTLE_READINGS = 10;

/// The JS objects once the work of past calls has ended: two readings 20 ms apart count about the same.
/// On a loaded machine a closed connection's last callbacks can run many milliseconds after its response.
async function settledObjects(): Promise<Objects> {
  let last = await collectedObjects();
  for (let read = 1; read < SETTLE_READINGS; read += 1) {
    const next = await collectedObjects();
    if (sameCounts(last.counts, next.counts)) return next;
    last = next;
  }
  return last;
}

/// Types of the objects the JIT makes as it compiles code: they say nothing of what a call keeps.
const COMPILED = /CodeBlock$|Executable$|^Structure(RareData)?$/;

/// Growth per call from one reading to the next.
function rate(from: number, to: number, calls: number): number {
  return (to - from) / calls;
}

/// What runs of calls keep on the JS heap, one run after another.
/// The JIT goes on compiling hot code for thousands of calls, and that code counts as heap.
/// So this reads JS objects only.
/// Each run starts from the reading the last one ended with, so a run reads the heap twice, not three times.
export class KeptObjects {
  #last: Objects | undefined;

  /// Reads the heap now. The next run starts from this reading.
  async read(): Promise<void> {
    this.#last = await settledObjects();
  }

  /// What each of `count` calls of `work` keeps.
  /// With `halves`, the heap is also read after half the calls, and the smaller growth of the two halves counts, for the bytes and for each type.
  /// A call that keeps something keeps it in both halves. The JIT compiles in bursts that mostly fall in one.
  /// Without, the run costs one reading less, for work whose code the JIT has finished with.
  async perCall(work: () => Promise<unknown>, count: number, halves = true): Promise<KeptPerCall> {
    const start = this.#last ?? (await settledObjects());
    this.#last = undefined;
    const half = halves ? Math.floor(count / 2) : 0;
    for (let i = 0; i < half; i += 1) await work();
    const middle = halves ? await settledObjects() : undefined;
    for (let i = half; i < count; i += 1) await work();
    const end = await settledObjects();
    this.#last = end;
    let type = "";
    let objects = 0;
    for (const [name, n] of Object.entries(end.counts)) {
      if (COMPILED.test(name)) continue;
      const before = start.counts[name] ?? 0;
      const added =
        middle === undefined
          ? rate(before, n, count)
          : Math.min(rate(before, middle.counts[name] ?? 0, half), rate(middle.counts[name] ?? 0, n, count - half));
      if (added > objects) {
        objects = added;
        type = name;
      }
    }
    const bytes =
      middle === undefined
        ? rate(start.bytes, end.bytes, count)
        : Math.min(rate(start.bytes, middle.bytes, half), rate(middle.bytes, end.bytes, count - half));
    return { bytes, objects, type };
  }
}

/// An authenticator that makes every request the given actor.
export function fixedAuthenticator(actor: Actor): Authenticator {
  return () => Promise.resolve(actor);
}

/// Composes routes from `specs`, or every module in `state`, using the server's `matchit` path-first matching.
/// Each path runs only its own handlers. Unsupported methods return 405 with `Allow`, matching axum.
/// Unknown paths return the route-not-found 404. JSON rejections and the state's authenticator run before handlers.
/// The app omits the module gate, version stamp, health route, and web app.
/// Use `router(state)` from `server/src/server` for the complete server.
export function moduleApp(state: AppState, specs?: ModuleSpec[]): Hono<OmzEnv> {
  const owners = (specs ?? state.modules().map((m) => m.spec)).map((one) => ({
    app: one.routes(state),
    gate: undefined,
  }));
  const authenticate: MiddlewareHandler<OmzEnv> = async (c, next) => {
    c.set("actor", await state.authenticator()(state, c.req.raw.headers));
    await next();
  };
  return compose(routeTree(owners), () => OmzError.notFound("route").toResponse(), [
    takePeer,
    jsonRejections,
    authenticate,
  ]);
}

/// A login role of its own for one test, created with `OMZ_TEST_DATABASE_URL`'s role (which needs CREATEROLE)
/// and dropped by [`TempRole.drop`]. The creating role is granted membership, so it can end the role's sessions.
export class TempRole {
  private constructor(
    private readonly admin: postgres.Sql,
    readonly name: string,
    readonly password: string,
  ) {}

  /// Returns `null` when `OMZ_TEST_DATABASE_URL` is unset. The helper writes a skip note to stderr.
  static async create(): Promise<TempRole | null> {
    const base = process.env["OMZ_TEST_DATABASE_URL"];
    if (base === undefined || base === "") {
      process.stderr.write("skipped: OMZ_TEST_DATABASE_URL is not set\n");
      return null;
    }
    const admin = postgres(base, { max: 1, onnotice: () => {}, connect_timeout: 10 });
    const name = `omz_r_${uuidSimple(newId())}`;
    const password = uuidSimple(newId());
    // DDL takes no bind parameters, so PostgreSQL's own format() quotes the name (%I) and the password (%L).
    const [statement] = await admin<{ q: string }[]>`
      SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', ${name}::text, ${password}::text) AS q`;
    await admin.unsafe(statement!.q);
    await admin`GRANT ${admin(name)} TO current_user`;
    return new TempRole(admin, name, password);
  }

  /// `OMZ_TEST_DATABASE_URL` signed in as this role, on `database` (default: the URL's own).
  url(database?: string): string {
    const url = new URL(process.env["OMZ_TEST_DATABASE_URL"] ?? "");
    url.username = this.name;
    url.password = this.password;
    if (database !== undefined) url.pathname = `/${database}`;
    return url.toString();
  }

  /// Drops what the role owns in every other `omz_t_…` database, connecting to each in turn.
  private async dropOwnedInTestDatabases(): Promise<void> {
    const rows = await this.admin.unsafe<{ datname: string }[]>(
      `SELECT DISTINCT d.datname FROM pg_shdepend s JOIN pg_database d ON d.oid = s.dbid
       WHERE s.refclassid = 'pg_authid'::regclass AND s.refobjid = $1::regrole
         AND d.datname <> current_database() AND d.datname LIKE 'omz\\_t\\_%'`,
      [this.name],
    );
    for (const { datname } of rows) {
      const url = new URL(process.env["OMZ_TEST_DATABASE_URL"] ?? "");
      url.pathname = `/${datname}`;
      const there = postgres(url.toString(), { max: 1, onnotice: () => {}, connect_timeout: 10 });
      try {
        await there`DROP OWNED BY ${there(this.name)}`;
      } catch (error) {
        // The database went away meanwhile (3D000): nothing of the role is left there.
        if ((error as { code?: string }).code !== "3D000") throw error;
      } finally {
        await there.end({ timeout: 5 });
      }
    }
  }

  /// Ends the role's sessions and drops its `omz_t_…` test databases.
  /// It also drops objects owned in the current database and removes the role.
  /// Retries for several seconds while terminated sessions exit.
  async drop(): Promise<void> {
    // Inside a run, its databases are buried ([`bury`]) instead of dropped.
    // When objects in a buried database still need the role (2BP01), they are dropped there.
    const run = runTag();
    try {
      for (let attempt = 0; ; attempt += 1) {
        try {
          await endSessions(this.admin, "usename = $1", this.name);
          // Test databases it owns go first (a [`TempDb`] dropped later is then a no-op).
          const owned = await this.admin.unsafe<{ datname: string }[]>(
            "SELECT datname FROM pg_database WHERE datdba = $1::regrole AND datname LIKE 'omz\\_t\\_%'",
            [this.name],
          );
          for (const { datname } of owned) {
            await endSessions(this.admin, "datname = $1", datname);
            const grave = run === "" ? null : await bury(this.admin, run, datname);
            if (grave === null) await this.admin`DROP DATABASE IF EXISTS ${this.admin(datname)}`;
          }
          await this.admin`DROP OWNED BY ${this.admin(this.name)}`;
          await this.admin`DROP ROLE IF EXISTS ${this.admin(this.name)}`;
          return;
        } catch (error) {
          if (attempt >= 50) throw error;
          // Objects in a buried database (its own, or a TempDb's it made objects in) still need the role.
          // Dropping those objects there frees it without a DROP DATABASE and the checkpoint that waits.
          if ((error as { code?: string }).code === "2BP01") await this.dropOwnedInTestDatabases();
          await Bun.sleep(100);
        }
      }
    } finally {
      await this.admin.end({ timeout: 5 });
    }
  }
}
