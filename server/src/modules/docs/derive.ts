/**
 * Derived content. After updates land (throttled) and after every server write, the page's Yjs document is read
 * as a validated doc. Derived columns and links are refreshed in one transaction (`content_rev`+1).
 */

import {
  OmzError,
  type Sql,
  type Tx,
  arr,
  dbg,
  jsonParam,
  logger,
  rawJson,
  transaction,
} from "../../core/index.ts";
import { Damage, Doc, FRAGMENT, PageRead, type Refs, readFull } from "../../lib/docmodel/index.ts";
import { type Changed, changed as afterChanged, errored, failing } from "./after_derive.ts";
import { type DerivedWire, type DocRead, derivedWire, docFromWire } from "./blocking.ts";
import { type LinkRow, linkRows } from "./derived.ts";
import { offRuntime, runTask } from "./convert.ts";
import { staged } from "./db/pieces.ts";
import { FAILING_ALERT, Lane, Note, YIELDED, classOf } from "./derive_state.ts";
import { type Author, type DocState, FLUSH_WAIT, type Replica, internal, isDomainError } from "./room/index.ts";
import { type DocRoom, notHoldingRefreshLock, outsideRefreshLock } from "./room/store.ts";
import { timeout } from "./sync.ts";

export {
  Damaged,
  type DamagedBlock,
  type Heading,
  type LinkRow,
  MAX_TARGET_CHARS,
  PLACEHOLDER_ID_PREFIX,
  damaged,
  headings,
  isPlaceholderUrl,
  linkRows,
} from "./derived.ts";

const log = logger("omz_docs::derive");

/** Lock waits in a refresh's transaction; a refresh that times out (55P03) is left for the next edit or the sweep. */
export const DERIVE_LOCK_TIMEOUT = "3s";
/** A REST write waits this long at most for its derive (past it the write answers; the derive goes on). */
export const DERIVE_WAIT_REST = 5_000; // ms
/** Background derives (socket updates, the drain, the boot sweep) and a derive's own permit wait. */
export const DERIVE_WAIT_BG = 30_000; // ms

/**
 * The page's current document as a client would show it. `signal` (the request's) ends the wait for the room
 * when the caller is gone, as a dropped future did. A large document is read in the blocking pool.
 */
export async function readDoc(room: DocRoom, signal?: AbortSignal): Promise<Doc> {
  const at = await readFloor(room, signal);
  if (at.read instanceof PageRead) {
    return at.read.doc;
  }
  return docFromWire((await readLarge(at.st, at.version, at.read)).doc);
}

/** A large document's read for a write ([`DocRead`]): in the blocking pool, once per version of the document. */
export async function readLarge(st: DocState, version: number, replica: Replica): Promise<DocRead> {
  const kept = st.recall<DocRead>(READ);
  if (kept !== undefined) {
    return kept;
  }
  const read = await runTask("readDoc", true, { replica });
  st.remember(READ, version, read);
  return read;
}

const READ = "read";
const DERIVED = "derived";

/**
 * The room's document as a derive reads it, with the ticket of the last update it holds and the last stored seq.
 * A small document is read here. For a large one this is the replica the blocking pool reads, at the document's
 * version.
 */
interface Floor {
  read: PageRead | Replica;
  st: DocState;
  version: number;
  ticket: number;
  floor: number;
}

// The read, the ticket of the last update it holds, and the last stored seq, all under one room guard.
async function readFloor(room: DocRoom, signal?: AbortSignal): Promise<Floor> {
  return room.readBlocking((r, st): Floor => {
    const floor = r.durableSeq();
    const ydoc = st.doc();
    let read: PageRead | Replica;
    if (!ydoc.share.has(FRAGMENT)) {
      read = new PageRead(Doc.empty(), new Map(), Damage.default());
    } else {
      read = r.offloadsDoc() ? st.replica() : readFull(ydoc.getXmlFragment(FRAGMENT));
    }
    return { read, st, version: st.changes(), ticket: r.issued(), floor };
  }, signal);
}

// The derived columns of the read (`Derived::of`). For a large document the blocking pool makes the read too.
// This runs once per version of the document: a derive of an unchanged document derives the same columns.
async function derivedOf(at: Floor): Promise<DerivedWire> {
  if (at.read instanceof PageRead) {
    const read = at.read;
    return offRuntime(() => derivedWire(read));
  }
  const kept = at.st.recall<DerivedWire>(DERIVED);
  if (kept !== undefined) {
    return kept;
  }
  const d = await runTask("derive", true, { replica: at.read, fragment: true });
  at.st.remember(DERIVED, at.version, d);
  return d;
}

/**
 * Refreshes derived content in its own task (a caller's cancel never splits it) and waits at most
 * [`DERIVE_WAIT_BG`]: the new `content_rev`, null when nothing changed. `signal` (the request's) ends only the wait
 * (rejecting with its reason) when the caller is gone; the task goes on.
 */
export async function refresh(room: DocRoom, author: Author, signal?: AbortSignal): Promise<number | null> {
  return run(room, author, DERIVE_WAIT_BG, Lane.Interactive, signal);
}

/** [`refresh`] waiting at most `wait` ms: `docs_derive_busy` past it, and the task still commits. */
export async function refreshWithin(
  room: DocRoom,
  author: Author,
  wait: number,
  signal?: AbortSignal,
): Promise<number | null> {
  return run(room, author, wait, Lane.Interactive, signal);
}

/** The sweeper's derive: it steps aside (`docs_derive_yielded`) while an interactive derive waits. */
export async function refreshSwept(room: DocRoom, signal?: AbortSignal): Promise<number | null> {
  return run(room, { person: null, api_key: null, via_agent: false }, DERIVE_WAIT_BG, Lane.Sweep, signal);
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

// The derive runs as its own task (Rust `tokio::spawn`): past `wait` the caller gets `docs_derive_busy` and the task
// goes on to commit, exactly as the dropped JoinHandle left it running. A caller gone (`signal`) stops waiting too,
// and the task commits. Spawned tasks do not inherit task-locals, so the task runs outside any refresh stripe.
async function run(
  room: DocRoom,
  author: Author,
  wait: number,
  lane: Lane,
  signal?: AbortSignal,
): Promise<number | null> {
  signal?.throwIfAborted();
  notHoldingRefreshLock();
  const running = room.store().derive().start();
  const task: Promise<Outcome<number | null>> = outsideRefreshLock(async () => {
    try {
      return { ok: true as const, value: await deriveTask(room, author, lane) };
    } catch (error) {
      return { ok: false as const, error };
    } finally {
      running.drop();
    }
  });
  const out = await joinWithin(task, wait, signal);
  if (!out.ok) {
    throw deriveBusy();
  }
  if (out.value.ok) {
    return out.value.value;
  }
  throw joined(out.value.error);
}

// `time::timeout(wait, join_handle)`: only the wait ends (at `wait`, or rejecting with the reason once `signal`
// aborts); the task never does.
async function joinWithin<T>(
  task: Promise<T>,
  wait: number,
  signal: AbortSignal | undefined,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (signal === undefined) {
    return timeout(wait, task);
  }
  const { promise: gone, reject } = Promise.withResolvers<never>();
  const onAbort = (): void => reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    return await timeout(wait, Promise.race([task, gone]));
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

// An error the task returned stays as it is: a raw database error, as sqlx's became `Error::Db`. Anything else
// thrown in it is what a panicked task was in Rust.
function joined(error: unknown): unknown {
  if (error instanceof OmzError || isDomainError(error)) return error;
  const e = OmzError.from(error);
  if (e.kind !== "internal") return e;
  return internal(`derive task: ${error instanceof Error ? error.message : String(error)}`);
}

async function deriveTask(room: DocRoom, author: Author, lane: Lane): Promise<number | null> {
  const held = await room.store().withRefreshLock(
    room.id,
    async (): Promise<Outcome<Changed | null>> => {
      try {
        return { ok: true, value: await refreshHeld(room, author, lane) };
      } catch (error) {
        return { ok: false, error };
      }
    },
  );
  let out: Outcome<number | null>;
  let changed: Changed | null = null;
  if (held.ok) {
    out = { ok: true, value: held.value === null ? null : held.value.rev };
    changed = held.value;
  } else {
    out = { ok: false, error: held.error };
  }
  const n = room.store().derive().settled(room.id, out.ok ? null : out.error);
  if (n === Note.Warn) {
    failing(room);
  }
  if (!out.ok) {
    errored(room, OmzError.from(out.error));
  }
  note(room.id, n, out);
  if (changed !== null) {
    await afterChanged(room, changed);
  }
  if (!out.ok) {
    throw out.error;
  }
  return out.value;
}

function note(page: string, n: Note, out: Outcome<number | null>): void {
  if (out.ok) return;
  const e = out.error;
  // A `&str` field is recorded with Debug (quoted); `%e` is the error's Display.
  const cls = dbg(classOf(e));
  const error = OmzError.from(e).message;
  switch (n) {
    case "Quiet":
      break;
    case "Warn":
      log.warn("deriving the page failed; the next edit or sweep retries", { page, class: cls, error });
      break;
    case "Alert":
      log.error("the page keeps failing to derive", { page, class: cls, error, failures: FAILING_ALERT });
      break;
  }
}

function deriveBusy(): OmzError {
  return OmzError.domain(
    503,
    "docs_derive_busy",
    "derived content is busy; the change is stored and is derived later",
    "Retry in a moment; nothing was lost.",
  );
}

function deriveYielded(): OmzError {
  return OmzError.domain(
    503,
    YIELDED,
    "the sweep stepped aside for an interactive derive",
    "Nothing to do: the next sweep pass derives the page.",
  );
}

/** Where a refresh's read stands in the update log: every update up to `floor` is in the read. */
interface Batch {
  page: string;
  d: DerivedWire;
  author: Author;
  floor: number;
  first: boolean;
}

// Never from a read older than `derived_seq`; null when nothing changed.
async function refreshHeld(room: DocRoom, author: Author, lane: Lane): Promise<Changed | null> {
  const db = room.store().db;
  const first = await firstDerive(db, room.id);
  const at = await readFloor(room);
  const read = derivedOf(at);
  // Awaited below, after the store waits (as Rust derived after them); a failure surfaces there.
  read.catch(() => undefined);
  await room.waitDurable(at.ticket, FLUSH_WAIT);
  const credited = (await newestAuthor(db, room.id, room.durableSeq())) ?? author;
  const d = await read;
  const readAt = at.floor;
  const floor = first === null ? readAt : Math.max(first, readAt);
  const b: Batch = { page: room.id, d, author: credited, floor, first: first !== null };
  const got = await room.store().derive().permit(lane, DERIVE_WAIT_BG);
  if (got.kind === "Busy") throw deriveBusy();
  if (got.kind === "Yield") throw deriveYielded();
  let stored: [number, string] | null;
  try {
    stored = await store(db, b);
  } finally {
    got.permit.drop();
  }
  if (stored === null) return null;
  const [rev, spaceId] = stored;
  return changedOf(rev, spaceId, d, credited);
}

// What follows the derive: the body's text and the people it names, read with the derive.
function changedOf(rev: number, spaceId: string, d: DerivedWire, author: Author): Changed {
  return { rev, space_id: spaceId, text: d.text, mentions: d.mentions, author };
}

// Whom the read's updates credit: the newest attributed one not derived yet (a socket edit's person).
async function newestAuthor(db: Sql, page: string, upto: number): Promise<Author | null> {
  const rows = await db.unsafe<{ person_id: string | null; api_key_id: string | null; via_agent: boolean }[]>(
    `SELECT u.person_id, u.api_key_id, u.via_agent FROM omz.docs_page_updates u
         JOIN omz.docs_pages p ON p.id = u.page_id
         WHERE u.page_id = $1 AND u.seq > p.derived_seq AND u.seq <= $2 AND u.person_id IS NOT NULL
         ORDER BY u.seq DESC LIMIT 1`,
    [page, upto],
  );
  const row = rows[0];
  if (row === undefined) return null;
  return { person: row.person_id, api_key: row.api_key_id, via_agent: row.via_agent };
}

// A never-derived page (`derived_seq` 0): a floor taken before the read, so every update not in it gets a later seq.
async function firstDerive(db: Sql, page: string): Promise<number | null> {
  // `query_scalar`: the first column (PostgreSQL names it `case`).
  const rows = await db.unsafe(
    `SELECT CASE WHEN derived_seq = 0
                THEN nextval(pg_get_serial_sequence('omz.docs_page_updates', 'seq')::regclass) END
         FROM omz.docs_pages WHERE id = $1`,
    [page],
  ).values();
  const seq = rows[0]?.[0] as string | number | bigint | null | undefined;
  return seq === undefined || seq === null ? null : Number(seq);
}

async function store(db: Sql, b: Batch): Promise<[number, string] | null> {
  return transaction(db, async (tx): Promise<[number, string] | null> => {
    await tx.unsafe("SELECT set_config('lock_timeout', $1, true)", [DERIVE_LOCK_TIMEOUT]);
    const rev = await writeColumns(tx, b);
    if (rev === null && !b.first) {
      await tx.unsafe("UPDATE omz.docs_pages SET derived_seq = $2 WHERE id = $1 AND derived_seq < $2", [
        b.page,
        b.floor,
      ]);
      return null;
    }
    if (rev === null) {
      await tx.unsafe("UPDATE omz.docs_pages SET derived_seq = $2 WHERE id = $1 AND derived_seq = 0", [
        b.page,
        b.floor,
      ]);
    }
    await replaceLinkRows(tx, b.page, b.d.links);
    return rev;
  });
}

async function writeColumns(tx: Tx, b: Batch): Promise<[number, string] | null> {
  const params: unknown[] = [
    b.page,
    jsonParam(tx, rawJson(b.d.json)),
    b.d.text,
    jsonParam(tx, rawJson(b.d.outline)),
    jsonParam(tx, rawJson(b.d.damage)),
    b.floor,
    b.author.person,
    b.author.api_key,
    b.author.via_agent,
  ];
  // A large page's JSON and text go ahead in pieces (`db/pieces.ts`).
  const a = await staged(tx, params, { 2: b.d.json, 3: b.d.text });
  const rows = await tx.unsafe<{ content_rev: number; space_id: string }[]>(
    `UPDATE omz.docs_pages SET content_json = ${a(2, "jsonb")}, content_text = ${a(3, "text")}, outline = $4, damage = $5, derived_seq = $6,
           content_rev = content_rev + 1, edited_at = now(),
           updated_by = coalesce($7, updated_by), updated_api_key_id = $8, updated_via_agent = $9
         WHERE id = $1 AND derived_seq <= $6
           AND (content_json IS DISTINCT FROM ${a(2, "jsonb")} OR content_text IS DISTINCT FROM ${a(3, "text")} OR damage IS DISTINCT FROM $5)
         RETURNING content_rev, space_id`,
    params as never,
  );
  const row = rows[0];
  return row === undefined ? null : [Number(row.content_rev), row.space_id];
}

/** Makes `page`'s link rows exactly its references'. */
export async function replaceLinks(tx: Tx, page: string, r: Refs): Promise<void> {
  await replaceLinkRows(tx, page, linkRows(r));
}

/** Makes `page`'s link rows exactly `rows` ([`linkRows`], made in the blocking pool for a large page). */
export async function replaceLinkRows(tx: Tx, page: string, rows: LinkRow[]): Promise<void> {
  const targets = rows.map((row) => row[0]);
  const kinds = rows.map((row) => row[1]);
  const to = rows.map((row) => row[2]);
  await tx.unsafe("DELETE FROM omz.docs_page_links WHERE from_page = $1 AND NOT (target = ANY($2))", [
    page,
    targets,
  ]);
  await tx.unsafe(
    `INSERT INTO omz.docs_page_links (from_page, target, kind, to_page)
         SELECT $1, t, k, p FROM unnest($2::text[], $3::text[], $4::uuid[]) AS u(t, k, p)
         ON CONFLICT (from_page, target) DO NOTHING`,
    [page, targets, kinds, arr(to, "uuid")],
  );
}
