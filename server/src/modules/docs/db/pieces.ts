/**
 * Large values between the event loop and the database, in pieces.
 *
 * postgres.js writes a statement into one buffer on the event loop.
 * It measures and writes each parameter, then joins the message and copies it once more for the socket.
 * Cost: about 1.5 ms per MB on x86, mostly page faults.
 * A 4 MiB page's Yjs state as `bytea` text is 30 MB, so one statement held the loop for 50 ms.
 * The rows of one answer are joined and handled in one turn as well, however many there are.
 *
 * - [`staged`] sends a long text ahead in pieces, one statement each, into a temporary table.
 *   The table ends with the transaction. The statement reads the text back whole, so the stored value is the same.
 * - A long `bytea` is read as rows of [`pieceBytes`] each ([`PIECES_SQL`]), [`fetched`] a few rows per round trip,
 *   and put back together by [`byRow`].
 */
import type { Executor } from "../../../core/index.ts";
import { ownedBytes } from "../offload.ts";

/** The sizes the pieces go by. */
export interface Sizes {
  /** A text longer than this many UTF-16 units is staged (about 6 ms of the event loop sent whole) */
  stage: number;
  /** Each staged piece holds at most this many UTF-16 units (a statement of about 1 MB of ASCII) */
  piece: number;
  /** Bytes of a `bytea` a read in pieces asks for per row (2 MB of hex text) */
  bytes: number;
}

/** The sizes the server uses. */
export const SIZES: Readonly<Sizes> = { stage: 4 << 20, piece: 1 << 20, bytes: 1 << 20 };

let sizes: Readonly<Sizes> = SIZES;

/** Test hook: other sizes, so a small page goes through every path in pieces (undefined: [`SIZES`]). */
export function setPieceSizes(s: Readonly<Sizes> | undefined): void {
  sizes = s ?? SIZES;
}

/** Bytes of a `bytea` a read in pieces asks for per row. */
export function pieceBytes(): number {
  return sizes.bytes;
}

/** Rows [`fetched`] per round trip: 4 MB of hex text. */
export const PIECES_PER_FETCH = 2;

let lastCursor = 0;

/**
 * The rows of `sql` with `params`, [`PIECES_PER_FETCH`] per round trip, with copies of their last column
 * ([`ownedBytes`]). `tx` must be inside a transaction. The rows come through a cursor of the transaction
 * (`DECLARE` and `FETCH`), so each round trip is a statement of its own: a load's deadline can cancel it. The event
 * loop is free while the next rows come.
 */
export async function fetched(tx: Executor, sql: string, params: unknown[]): Promise<[Uint8Array[][], Uint8Array[]]> {
  lastCursor += 1;
  const cursor = `docs_pieces_${lastCursor}`;
  await tx.unsafe(`DECLARE ${cursor} NO SCROLL CURSOR FOR ${sql}`, params as never);
  const rows: Uint8Array[][] = [];
  const copies: Uint8Array[] = [];
  for (;;) {
    const batch = (await tx.unsafe(`FETCH ${PIECES_PER_FETCH} FROM ${cursor}`).raw()) as unknown as Uint8Array[][];
    rows.push(...batch);
    copies.push(...(await ownedBytes(batch.map((row) => row[row.length - 1] as Uint8Array))));
    if (batch.length < PIECES_PER_FETCH) break;
  }
  await tx.unsafe(`CLOSE ${cursor}`);
  return [rows, copies];
}

/**
 * A read of `bytea` values in pieces.
 * `rows` is a query (SQL text) with these columns: a row number `n` from 1, any other columns, the value `bytes`.
 * The answer has those columns, then the piece number `p` from 0 and the piece.
 * Each piece holds at most [`pieceBytes`], the bind parameter `$pieceParam`.
 * A value is read from its storage once (`|| ''`), not once per piece. An empty value is one empty piece.
 */
export function piecesSql(rows: string, columns: readonly string[], pieceParam: number): string {
  const kept = columns.map((c) => `r.${c}, `).join("");
  const n = `$${pieceParam}`;
  return (
    `SELECT r.n, ${kept}p, substring(r.bytes FROM p * ${n} + 1 FOR ${n}) FROM (` +
    `SELECT q.n, ${columns.map((c) => `q.${c}, `).join("")}q.bytes || ''::bytea AS bytes FROM (${rows}) q) r ` +
    `CROSS JOIN LATERAL generate_series(0, greatest(octet_length(r.bytes) - 1, 0) / ${n}) p`
  );
}

/** One value of a read in pieces: its other columns as the database sent them, and its pieces in order. */
export interface PiecedRow {
  columns: Uint8Array[];
  pieces: Uint8Array[];
}

/**
 * The rows of a [`piecesSql`] read as [`fetched`] returned them (`rows`, and `copies` of their pieces), each value's
 * pieces in order, by row number.
 */
export function byRow(rows: readonly Uint8Array[][], copies: readonly Uint8Array[]): PiecedRow[] {
  const keyed = rows.map((row, i) => ({
    n: numberOf(row[0]),
    p: numberOf(row[row.length - 2]),
    columns: row.slice(1, -2),
    piece: copies[i] as Uint8Array,
  }));
  keyed.sort((x, y) => x.n - y.n || x.p - y.p);
  const out: PiecedRow[] = [];
  for (const k of keyed) {
    (out[k.n - 1] ??= { columns: k.columns, pieces: [] }).pieces.push(k.piece);
  }
  return out;
}

/** An integer column as the database sent it (its decimal text). */
export function numberOf(raw: Uint8Array | undefined): number {
  return Number(Buffer.from(raw ?? new Uint8Array()).toString("latin1"));
}

/** How a statement reads its parameter `n`: `$n`, or the staged text `$n` keys, cast to `type`. */
export type Arg = (n: number, type: string) => string;

/** Every parameter read as itself. */
export const plain: Arg = (n) => `$${n}`;

/** Whether [`staged`] sends `text` in pieces. */
export function isLong(text: string): boolean {
  return text.length > sizes.stage;
}

// Where the next piece of `text` from `at` ends: never between the two halves of a surrogate pair.
function pieceEnd(text: string, at: number): number {
  const end = Math.min(at + sizes.piece, text.length);
  const last = text.charCodeAt(end - 1);
  return end < text.length && last >= 0xd8_00 && last <= 0xdb_ff ? end - 1 : end;
}

/** `text` cut as [`staged`] sends it. */
export function pieces(text: string): string[] {
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    const end = pieceEnd(text, at);
    out.push(text.slice(at, end));
    at = end;
  }
  return out;
}

let lastKey = 0;

/**
 * Stages each text of `texts` (by parameter number) that [`isLong`]. Its pieces go to the server ahead of the statement.
 * Then `params[n - 1]` becomes the key the statement reads it back by. Returns how the statement reads its parameters.
 * `tx` must be inside a transaction: the table is dropped at its end.
 * A role that may not make temporary tables sends every text whole, as before.
 */
export async function staged(tx: Executor, params: unknown[], texts: Readonly<Record<number, string>>): Promise<Arg> {
  const long = Object.entries(texts).filter(([, text]) => isLong(text));
  if (long.length === 0) {
    return plain;
  }
  const allowed = await tx.unsafe("SELECT has_database_privilege(current_database(), 'TEMP') AS ok");
  if ((allowed[0] as { ok?: unknown } | undefined)?.ok !== true) {
    return plain;
  }
  await tx.unsafe(
    "CREATE TEMP TABLE IF NOT EXISTS docs_pieces (k int NOT NULL, i int NOT NULL, v text NOT NULL) ON COMMIT DROP",
  );
  // The pieces are stored as they come: compressing them only to join them again costs the server time.
  await tx.unsafe("ALTER TABLE pg_temp.docs_pieces ALTER COLUMN v SET STORAGE EXTERNAL");
  const keyed = new Set<number>();
  for (const [n, text] of long) {
    lastKey += 1;
    const key = lastKey;
    for (const [i, piece] of pieces(text).entries()) {
      await tx.unsafe("INSERT INTO pg_temp.docs_pieces (k, i, v) VALUES ($1, $2, $3)", [key, i, piece]);
    }
    params[Number(n) - 1] = key;
    keyed.add(Number(n));
  }
  return (n, type) =>
    keyed.has(n) ? `(SELECT string_agg(v, '' ORDER BY i) FROM pg_temp.docs_pieces WHERE k = $${n})::${type}` : `$${n}`;
}
