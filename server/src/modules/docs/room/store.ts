/**
 * Docs pages as rooms: the Yjs document of a page lives in `omz.docs_page_state` (one compacted state) plus
 * `omz.docs_page_updates` (later updates, attributed). A page without Yjs yet is seeded from its `content_json`.
 */

import { AsyncLocalStorage } from "node:async_hooks";

import postgres from "postgres";
import {
  type AppState,
  type Db,
  type Executor,
  type Sql,
  OmzError,
  PoolTimedOut,
  type WeakAppState,
  arr,
  logger,
  wrapSql,
} from "../../../core/index.ts";
import { convert } from "../convert.ts";
import { type Arg, byRow, fetched, isLong, numberOf, pieceBytes, piecesSql, plain, staged } from "../db/pieces.ts";
import { valueInPieces } from "../db/value.ts";
import { byteaParam } from "../offload.ts";
import { refresh } from "../derive.ts";
import { DeriveState } from "../derive_state.ts";
import { notePoolTimeout } from "../health.ts";
import { Mutex } from "../sync.ts";
import { type Author, type Room, type RoomStore, Stored, internal } from "./index.ts";
import { dbBusy } from "./permits.ts";
export { initialState, lenient, seeded } from "./seed.ts";

export type DocRoom = Room<DocsStore>;

const log = logger("omz_docs::room::store");

/** Largest compacted page an update that inserts may leave (413 / close 4413 `docs_page_full` past it). */
export const MAX_PAGE_BYTES = 32 << 20;
/** Connections reserved for room writers: a writer stores a whole queue per round trip, so a few serve every room. */
export const WRITER_CONNECTIONS = 4;
/** Derived-content refreshes of one page run one at a time (pages share one of these locks). */
export const REFRESH_STRIPES = 64;
/** How long a room writer waits for one of its connections (sqlx `acquire_timeout`). */
const WRITER_ACQUIRE_TIMEOUT = 5_000; // ms

/** The refresh stripe this async context holds (tokio `task_local!`); `held` turns false when the lock is released. */
interface Held {
  page: string;
  held: boolean;
}

const HELD = new AsyncLocalStorage<Held>();

/** The page whose refresh stripe this context holds, if any. */
function heldPage(): string | null {
  const h = HELD.getStore();
  return h?.held === true ? h.page : null;
}

/**
 * Runs `f` outside any refresh stripe this context holds, as a `tokio::spawn`ed task would. Spawned tasks do
 * not inherit task-locals, but async contexts are inherited: detached work started under the lock calls this.
 */
export function outsideRefreshLock<T>(f: () => T): T {
  return HELD.exit(f);
}

/** The docs room store: persistence plus the derived-content refresh after updates. */
export class DocsStore implements RoomStore {
  static readonly KIND = "page";
  static readonly DELETED = "page deleted";
  static readonly MAX_STATE_BYTES: number | null = MAX_PAGE_BYTES;
  static readonly TABLE_SPANS = true;
  readonly KIND = DocsStore.KIND;
  readonly DELETED = DocsStore.DELETED;
  readonly MAX_STATE_BYTES: number | null = DocsStore.MAX_STATE_BYTES;
  readonly TABLE_SPANS = DocsStore.TABLE_SPANS;

  readonly db: Sql;
  /** The room writers' own small pool (request traffic never starves keystroke storage) */
  private readonly writer: Sql;
  private readonly refreshing: Mutex<null>[];
  private readonly deriveState: DeriveState;
  private readonly stateRef: WeakAppState | null;
  private closing = false;

  constructor(db: Sql | Db, shared?: DocsStore, state?: AppState) {
    const pool = typeof db === "function" ? db : db.sql;
    this.db = pool;
    if (shared === undefined) {
      this.writer = writerPool(pool);
      this.refreshing = Array.from({ length: REFRESH_STRIPES }, () => new Mutex(null));
      this.deriveState = new DeriveState();
    } else {
      this.writer = shared.writer;
      this.refreshing = shared.refreshing;
      this.deriveState = shared.deriveState;
    }
    this.stateRef = state === undefined ? (shared?.stateRef ?? null) : state.downgrade();
  }

  /** This store's rooms serve `state`: derives tell its events, mentions, watchers and health counters. */
  serving(state: AppState): DocsStore {
    return new DocsStore(this.db, this, state);
  }

  /** The state the rooms serve, while it runs. */
  state(): AppState | null {
    return this.stateRef?.upgrade() ?? null;
  }

  // A database acquire that timed out shows on the health page.
  private async counted<T>(r: Promise<T>): Promise<T> {
    try {
      return await r;
    } catch (thrown) {
      const e = OmzError.from(thrown);
      const st = this.state();
      if (st !== null) notePoolTimeout(st, e);
      throw e;
    }
  }

  /** Derive permits, tasks and failures of this store's pages. */
  derive(): DeriveState {
    return this.deriveState;
  }

  /**
   * Runs `f` holding `page`'s refresh stripe.
   * Inside it, this task taking any stripe again is an immediate error, never a hang.
   */
  async withRefreshLock<T>(page: string, f: () => Promise<T>): Promise<T> {
    notHoldingRefreshLock();
    const stripe = this.refreshing[refreshStripe(page)];
    if (stripe === undefined) throw internal("refresh stripe");
    const guard = await stripe.lock();
    const held: Held = { page, held: true };
    try {
      return await HELD.run(held, f);
    } finally {
      held.held = false;
      guard.release();
    }
  }

  /**
   * The page's stored rows (seeded from `content_json` first when it has none), every statement bounded by `within`
   * ms. `signal` is the opener giving up (Rust drops the load future): the running statement is cancelled too.
   */
  async load(id: string, within: number, signal?: AbortSignal): Promise<Stored> {
    return this.counted(bounded(this.db, within, (db) => loadOrSeed(db, id), signal));
  }

  async appendBatch(id: string, rows: ReadonlyArray<readonly [Uint8Array, Author]>): Promise<number> {
    if (rows.length === 0) return 0;
    // The updates as a `bytea[]` literal made in the blocking pool (here when small). Bound as such, postgres.js
    // would hex-encode a large update on the event loop.
    const blobs = rows.map((r) => r[0]);
    const text = await convert("byteaArray", sizeOf(blobs), { rows: blobs });
    const people = arr(
      rows.map((r) => r[1].person),
      "uuid",
    );
    const keys = arr(
      rows.map((r) => r[1].api_key),
      "uuid",
    );
    const agents = arr(
      rows.map((r) => r[1].via_agent),
      "bool",
    );
    const seq = await this.counted(
      onWriter(this.writer, async (conn) => {
        const params: unknown[] = [id, byteaParam(conn, text), people, keys, agents];
        const insert = async (a: Arg): Promise<unknown> => {
          const out = await conn.unsafe(
            `WITH ins AS (INSERT INTO omz.docs_page_updates (page_id, "update", person_id, api_key_id, via_agent)
                            SELECT $1, u, p, k, a FROM unnest(${a(2, "text")}::bytea[], $3::uuid[], $4::uuid[], $5::bool[])
                                 WITH ORDINALITY AS t(u, p, k, a, n) ORDER BY n
                            RETURNING seq)
               SELECT max(seq) FROM ins`,
            params as never,
          );
          return (out[0] as { max: unknown } | undefined)?.max ?? null;
        };
        if (!isLong(text)) {
          return insert(plain);
        }
        // A large update goes ahead in pieces, in a transaction of its own (`db/pieces.ts`).
        return inTransaction(conn, async () => insert(await staged(conn, params, { 2: text })));
      }).catch((e: unknown) => Promise.reject(deletedPage(e))),
    );
    if (seq === null) throw internal("no seq for stored updates");
    return Number(seq);
  }

  async compact(id: string, upto: number, state: Uint8Array): Promise<number> {
    // The state as `bytea` input text made in the blocking pool (here when small), as `appendBatch` does.
    const text = await convert("bytea", state.byteLength, { bytes: state });
    return compact(this.writer, id, upto, text);
  }

  /** The pool is closing: an update stored from now on derives nothing (the next start's sweep derives it). */
  stopDerives(): void {
    this.closing = true;
  }

  async onUpdate(room: DocRoom): Promise<void> {
    if (this.closing) {
      return;
    }
    // Rust runs this in a spawned task: never inside the caller's refresh stripe.
    await outsideRefreshLock(async () => {
      try {
        await refresh(room, { person: null, api_key: null, via_agent: false });
      } catch (e) {
        log.debug("derive after an update failed (the derive logged it once)", {
          page: room.id,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    });
  }

  async onRefused(id: string, author: Author, kind: string, bytes: number): Promise<void> {
    log.warn("docs socket message refused", { page: id, person: author.person, kind, bytes });
  }
}

/** Errs at once when this task holds a refresh stripe (taking one again, or waiting on a derive, would hang). */
export function notHoldingRefreshLock(): void {
  const held = heldPage();
  if (held === null) return;
  log.error("refresh while holding refresh_lock", { held });
  throw internal("refresh while holding refresh_lock");
}

/** The refresh stripe `page` shares with other pages. */
export function refreshStripe(page: string): number {
  const hex = page.replace(/-/g, "");
  return Number(BigInt(`0x${hex}`) % BigInt(REFRESH_STRIPES));
}

// Bytes of `blobs`.
function sizeOf(blobs: readonly Uint8Array[]): number {
  return blobs.reduce((n, b) => n + b.byteLength, 0);
}

/** A small pool on the same database, for room writers only. */
export function writerPool(db: Sql): Sql {
  const o = (db as unknown as { options: Record<string, unknown> }).options;
  const connection = (o["connection"] ?? {}) as Record<string, unknown>;
  const options = {
    ...o,
    max: WRITER_CONNECTIONS,
    connect_timeout: WRITER_ACQUIRE_TIMEOUT / 1000,
    connection: { ...connection, application_name: "omz-docs-rooms" },
    parsers: { ...(o["parsers"] as object) },
    serializers: { ...(o["serializers"] as object) },
    shared: { retries: 0, typeArrayMap: {} },
  };
  // postgres.js takes an already-parsed options object as is (it carries `shared`); connections open lazily.
  // Wrapped as core wraps every pool (arrays bind as typed arrays, as sqlx bound `Vec<T>`).
  return wrapSql(
    postgres(options as unknown as postgres.Options<Record<string, postgres.PostgresType>>),
  ) as unknown as Sql;
}

type Reserved = Awaited<ReturnType<Sql["reserve"]>>;

/** Runs `f` on one writer connection, acquired within [`WRITER_ACQUIRE_TIMEOUT`] (else `PoolTimedOut`). */
async function onWriter<T>(writer: Sql, f: (conn: Reserved) => Promise<T>): Promise<T> {
  const reserving = writer.reserve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), WRITER_ACQUIRE_TIMEOUT);
  });
  let conn: Reserved | null;
  try {
    conn = await Promise.race([reserving, expired]);
  } finally {
    clearTimeout(timer);
  }
  if (conn === null) {
    reserving.then(
      (late) => late.release(),
      () => undefined,
    );
    throw OmzError.db(new PoolTimedOut());
  }
  try {
    return await f(conn);
  } finally {
    conn.release();
  }
}

/** Everything needed to rebuild a page document, oldest first (the room engine's `Stored`). */
export { Stored };

/**
 * Runs a room load's `read` in one transaction whose every statement ends within `within` (ms), lock waits included.
 * A load the opener drops stops at once. `signal` aborts it, as Rust drops the future at its deadline
 * or when its caller goes away. A connection still awaited is given back unused when it comes. The running statement
 * gets a cancel request, no further statement starts and nothing commits. The statement timeout cancels
 * it on the server as well.
 */
export async function bounded<T>(
  db: Sql,
  within: number,
  read: (conn: Executor) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = new LoadDeadline(within, signal);
  try {
    const conn = await deadline.acquire(db);
    try {
      return await inBoundedTx(conn, within, read, deadline);
    } finally {
      // a cancel request still on its way must not reach the next user of this connection
      await deadline.cancelled();
      conn.release();
    }
  } finally {
    deadline.clear();
  }
}

async function inBoundedTx<T>(
  conn: Reserved,
  within: number,
  read: (conn: Executor) => Promise<T>,
  deadline: LoadDeadline,
): Promise<T> {
  const ms = String(Math.min(Math.max(Math.floor(within), 1), 2147483647));
  const tx = deadline.wrap(conn as unknown as Executor);
  let open = false;
  try {
    await tx.unsafe("BEGIN");
    open = true;
    await tx.unsafe("SELECT set_config('statement_timeout', $1, true)", [ms]);
    let out: T;
    try {
      out = await read(tx);
    } catch (e) {
      throw pastDeadline(OmzError.from(e));
    }
    await tx.unsafe("COMMIT");
    open = false;
    return out;
  } catch (e) {
    if (open) {
      await deadline.cancelled();
      await rollback(conn);
    }
    throw OmzError.from(e);
  }
}

// Ends an open load transaction; a cancel request meant for the statement before may still hit the first try.
async function rollback(conn: Reserved): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await conn.unsafe("ROLLBACK");
      return;
    } catch {
      // retried once
    }
  }
}

interface Cancellable {
  cancel(): unknown;
}

/** How long a load waits for its cancel requests to reach the server before it gives its connection back. */
const CANCEL_SENT_WAIT = 5_000; // ms

// Sends `query` a cancel request; settles once the server took it (its backend got the signal). postgres.js's
// own `cancel()` drops that promise, so its canceller is called directly when there is one.
function cancelQuery(query: Cancellable): Promise<unknown> {
  const q = query as Cancellable & { canceller?: ((q: unknown) => Promise<unknown>) | null };
  const canceller = q.canceller;
  if (typeof canceller !== "function") {
    query.cancel();
    return Promise.resolve();
  }
  q.canceller = null;
  return canceller(q).catch(() => undefined);
}

/**
 * The end of one room load: its deadline (`within`) or the opener giving up (`signal`). Past it the running
 * statement is cancelled and no new one starts.
 */
class LoadDeadline {
  private expired = false;
  private readonly running = new Set<Cancellable>();
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly ended = new AbortController();
  private readonly sent: Promise<unknown>[] = [];
  private readonly signal: AbortSignal | undefined;
  private readonly onAbort = (): void => this.expire();

  constructor(within: number, signal?: AbortSignal) {
    this.timer = setTimeout(() => this.expire(), Math.max(within, 0));
    this.signal = signal;
    if (signal?.aborted === true) {
      this.expire();
    } else {
      signal?.addEventListener("abort", this.onAbort, { once: true });
    }
  }

  private expire(): void {
    if (this.expired) return;
    this.expired = true;
    this.ended.abort();
    for (const q of this.running) this.sent.push(cancelQuery(q));
  }

  /**
   * Settles once every cancel request this load sent reached the server (at most [`CANCEL_SENT_WAIT`]). A backend
   * that is idle by then drops the request, so statements after it run uncancelled.
   */
  async cancelled(): Promise<void> {
    if (this.sent.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CANCEL_SENT_WAIT);
    });
    try {
      await Promise.race([Promise.all(this.sent), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** A connection of `db` for this load; one that comes after the load ended goes straight back to the pool. */
  async acquire(db: Sql): Promise<Reserved> {
    if (this.expired) throw dbBusy("opening this document");
    const reserving = db.reserve();
    const ended = this.ended.signal;
    const gaveUp = new Promise<null>((resolve) => {
      ended.addEventListener("abort", () => resolve(null), { once: true });
    });
    const conn = await Promise.race([reserving, gaveUp]);
    if (conn === null) {
      reserving.then(
        (late) => late.release(),
        () => undefined,
      );
      throw dbBusy("opening this document");
    }
    return conn;
  }

  /** Tracks `query` until it settles. */
  run<Q extends Cancellable & PromiseLike<unknown>>(query: Q): Q {
    if (this.expired) {
      this.sent.push(cancelQuery(query));
    } else {
      this.running.add(query);
      const done = (): void => {
        this.running.delete(query);
      };
      query.then(done, done);
    }
    return query;
  }

  /** `conn` whose `unsafe` statements this deadline cancels. */
  wrap(conn: Executor): Executor {
    return new Proxy(conn, {
      get: (target, key, receiver) => {
        if (key !== "unsafe") return Reflect.get(target, key, receiver) as unknown;
        return (...args: Parameters<Executor["unsafe"]>) => {
          if (this.expired) throw dbBusy("opening this document");
          return this.run(target.unsafe(...args));
        };
      },
    });
  }

  clear(): void {
    clearTimeout(this.timer);
    this.signal?.removeEventListener("abort", this.onAbort);
    this.ended.abort();
  }
}

/** A statement the [`bounded`] timeout cancelled (57014): the open's deadline passed, so `503 db_busy` as well. */
export function pastDeadline(e: OmzError): OmzError {
  if (e.kind !== "db") return e;
  if (sqlStateOf(e.cause) !== "57014") return e;
  return dbBusy("opening this document");
}

/** The foreign key of `docs_page_updates.page_id`. */
const PAGE_FK = "docs_page_updates_page_id_fkey";

// Updates of a page deleted meanwhile break the page's foreign key: that is a 404, never a retry.
function deletedPage(e: unknown): unknown {
  const pg = e instanceof OmzError ? e.cause : e;
  const fk = sqlStateOf(pg) === "23503" && (pg as { constraint_name?: unknown }).constraint_name === PAGE_FK;
  return fk ? OmzError.notFound("page") : e;
}

function sqlStateOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const { name, code } = error as { name?: unknown; code?: unknown };
  return name === "PostgresError" && typeof code === "string" ? code : undefined;
}

async function loadOrSeed(db: Executor, id: string): Promise<Stored> {
  const first = await stored(db, id);
  if (first.snapshot !== null || first.updates.length > 0) return first;
  await seed(db, id);
  const again = await stored(db, id);
  if (again.snapshot === null && again.updates.length === 0) throw OmzError.notFound("page");
  return again;
}

/**
 * The page's stored rows: the snapshot and the updates after it, in one statement.
 * They come as the database sends them (`.raw()`), in pieces of at most [`pieceBytes`] (`db/pieces.ts`).
 * The blocking pool decodes and joins them (here when small).
 * postgres.js joins all the messages of one answer on the event loop.
 * A 4 MiB page's state came as 30 MB of hex in one row: about 40 ms of the event loop.
 */
export async function stored(db: Executor, id: string): Promise<Stored> {
  const [rows, copies] = await fetched(
    db,
    piecesSql(
      "SELECT row_number() OVER (ORDER BY x.o, x.seq) AS n, x.o, x.seq, x.bytes FROM (" +
        "SELECT 0 AS o, seq, state AS bytes FROM omz.docs_page_state WHERE page_id = $1 " +
        'UNION ALL SELECT 1, u.seq, u."update" FROM omz.docs_page_updates u ' +
        "WHERE u.page_id = $1 AND u.seq > coalesce((SELECT seq FROM omz.docs_page_state WHERE page_id = $1), 0)) x",
      ["o", "seq"],
      2,
    ),
    [id, pieceBytes()],
  );
  const values = byRow(rows, copies);
  const size = copies.reduce((n, b) => n + b.byteLength, 0);
  const bytes = await convert(
    "unhexJoined",
    size,
    { rows: values.map((v) => v.pieces) },
    { transfer: copies.map((b) => b.buffer as ArrayBuffer) },
  );
  let snapshot: [number, Uint8Array] | null = null;
  const updates: [number, Uint8Array][] = [];
  for (const [i, v] of values.entries()) {
    const seq = numberOf(v.columns[1]);
    if (numberOf(v.columns[0]) === 0) snapshot = [seq, bytes[i] as Uint8Array];
    else updates.push([seq, bytes[i] as Uint8Array]);
  }
  return { snapshot, updates };
}

// Builds the first Yjs state from the page's stored content (a new or imported page); a lost race is harmless.
// The content is read as its JSON text in pieces (`db/value.ts`).
// The blocking pool builds the state from it (the event loop when small).
// A large state goes back in pieces too ([`staged`]).
// postgres.js builds a statement's message on the event loop.
async function seed(db: Executor, id: string): Promise<void> {
  const text = await valueInPieces(
    db,
    "SELECT 1 AS n, convert_to(content_json::text, 'UTF8') AS bytes FROM omz.docs_pages " +
      "WHERE id = $1 AND deleted_at IS NULL",
    [id],
  );
  if (text === undefined) throw OmzError.notFound("page");
  // The state comes back as `bytea` input text: the hex of a large state is made in the pool too.
  const state = await convert("seed", text.byteLength, { json: text });
  const params: unknown[] = [id, byteaParam(db, state)];
  const a = await staged(db, params, { 2: state });
  await db.unsafe(
    `INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, 0, ${a(2, "bytea")}) ` +
      "ON CONFLICT (page_id) DO NOTHING",
    params as never,
  );
}

async function compact(db: Sql, id: string, upto: number, text: string): Promise<number> {
  return onWriter(db, async (conn) => {
    await conn.unsafe("BEGIN");
    try {
      // A large state goes ahead in pieces (`db/pieces.ts`).
      const params: unknown[] = [id, upto, byteaParam(conn, text)];
      const a = await staged(conn, params, { 3: text });
      await conn.unsafe(
        `INSERT INTO omz.docs_page_state (page_id, seq, state) VALUES ($1, $2, ${a(3, "bytea")})
         ON CONFLICT (page_id) DO UPDATE SET seq = EXCLUDED.seq, state = EXCLUDED.state, updated_at = now()
         WHERE omz.docs_page_state.seq < EXCLUDED.seq`,
        params as never,
      );
      const deleted = await conn.unsafe("DELETE FROM omz.docs_page_updates WHERE page_id = $1 AND seq <= $2", [
        id,
        upto,
      ]);
      await conn.unsafe("COMMIT");
      return deleted.count;
    } catch (e) {
      await conn.unsafe("ROLLBACK").catch(() => undefined);
      throw OmzError.from(e);
    }
  });
}

// `f` in a transaction on the reserved connection `conn`: committed when it resolves, rolled back when it throws.
async function inTransaction<T>(conn: Reserved, f: () => Promise<T>): Promise<T> {
  await conn.unsafe("BEGIN");
  try {
    const out = await f();
    await conn.unsafe("COMMIT");
    return out;
  } catch (e) {
    await conn.unsafe("ROLLBACK").catch(() => undefined);
    throw e;
  }
}
