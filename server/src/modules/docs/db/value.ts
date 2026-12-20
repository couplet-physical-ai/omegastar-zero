/**
 * One large value read from the database in pieces ([`fetched`], [`piecesSql`]), decoded and joined in the blocking
 * pool (here when small). The event loop never holds the whole value as one message.
 */
import type { Executor } from "../../../core/index.ts";
import { convert } from "../convert.ts";
import { byRow, fetched, pieceBytes, piecesSql } from "./pieces.ts";

/**
 * The bytes of the value `rows` selects (columns `n`, always 1, and `bytes`), or undefined when it selects no row.
 * `params` are its parameters; the piece size goes last. `tx` must be inside a transaction.
 */
export async function valueInPieces(tx: Executor, rows: string, params: readonly unknown[]): Promise<Uint8Array | undefined> {
  const [read, copies] = await fetched(tx, piecesSql(rows, [], params.length + 1), [...params, pieceBytes()]);
  const found = byRow(read, copies)[0];
  if (found === undefined) {
    return undefined;
  }
  const size = copies.reduce((n, b) => n + b.byteLength, 0);
  const [bytes] = await convert(
    "unhexJoined",
    size,
    { rows: [found.pieces] },
    { transfer: copies.map((b) => b.buffer as ArrayBuffer) },
  );
  return bytes as Uint8Array;
}
