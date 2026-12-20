//! Saved layouts in `omz.ui_sidebars`, one row per owner. Database failures throw `OmzError` (via `query`).

import { type Executor, NIL_UUID, OmzError, one, query, type Sql } from "../../core/index.ts";
import type { Layout } from "./layout.ts";

/** The owner the server default is kept under; people's ids are never nil. */
export const DEFAULT_OWNER: string = NIL_UUID;

/** A layout someone saved, and when (`updated_at` is chrono text, never a `Date`). */
export interface Stored {
  layout: Layout;
  updated_at: string;
}

interface SidebarRow {
  pinned: (string | null)[];
  more: (string | null)[];
  updated_at: string;
}

export async function load(pool: Sql, owner: string): Promise<Stored | undefined> {
  const rows = (await query(() =>
    pool.unsafe("SELECT pinned, more, updated_at FROM omz.ui_sidebars WHERE owner = $1", [owner]),
  )) as unknown as SidebarRow[];
  const row = rows[0];
  if (row === undefined) return undefined;
  // sqlx decodes `text[]` into `Vec<String>`: a NULL element fails the row (`ColumnDecode`, a 500 database error).
  for (const [index, list] of [row.pinned, row.more].entries()) {
    if (list.some((id) => id === null)) {
      throw OmzError.db(
        new Error(`error occurred while decoding column ${index}: unexpected null; try decoding as an \`Option\``),
      );
    }
  }
  return { layout: { pinned: row.pinned as string[], more: row.more as string[] }, updated_at: row.updated_at };
}

export async function save(conn: Executor, owner: string, layout: Layout): Promise<string> {
  const rows = (await query(() =>
    conn.unsafe(
      "INSERT INTO omz.ui_sidebars (owner, pinned, more) VALUES ($1, $2, $3) " +
        "ON CONFLICT (owner) DO UPDATE SET pinned = EXCLUDED.pinned, more = EXCLUDED.more, " +
        "updated_at = now() RETURNING updated_at",
      [owner, conn.array(layout.pinned) as never, conn.array(layout.more) as never],
    ),
  )) as unknown as { updated_at: string }[];
  return one(rows).updated_at;
}

export async function remove(pool: Sql, owner: string): Promise<void> {
  await query(() => pool.unsafe("DELETE FROM omz.ui_sidebars WHERE owner = $1", [owner]));
}
