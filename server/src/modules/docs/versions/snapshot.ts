/**
 * Snapshots of a page's head (content, title and Yjs state): named ones, the one a writer takes before replacing
 * content, and a restore's. Taken under the page row lock, numbered from the page's counter.
 */

import { type AppState, OmzError, one } from "../../../core/index.ts";

import { mergeUpdatesV1 } from "../blocking.ts";

import { type Caller, Level } from "../caller.ts";
import { convert } from "../convert.ts";
import { byteaParam } from "../offload.ts";
import { byRow, fetched, pieceBytes, piecesSql, staged } from "../db/pieces.ts";
import * as acl from "../db/acl.ts";
import { audit, begin, type Tx } from "../db/index.ts";
import { publishPage } from "../events.ts";
import { VERSION_COLUMNS, type Version, label, versionOf } from "../versions.ts";

/** What a snapshot records besides the head. */
export interface Snap {
  /** auto | named | restore | agent */
  kind: string;
  label: string | null;
  restored_from: number | null;
}

// `before_write` returning without committing: the transaction rolls back.
class NoSnapshot extends Error {}

/**
 * The snapshot a writer takes before replacing content (`agent` through an agent, else `auto`). Null when no label
 * is asked for and the newest version already holds the head.
 */
export async function beforeWrite(
  state: AppState,
  caller: Caller,
  page: string,
  rawLabel: string | null,
): Promise<number | null> {
  const trimmed = rawLabel === null ? null : rawLabel.trim();
  const asked = trimmed !== null && trimmed !== "" ? label(trimmed) : null;
  const snap: Snap = {
    kind: caller.viaAgent() ? "agent" : "auto",
    label: asked,
    restored_from: null,
  };
  let taken: [number, string];
  try {
    taken = await locked(state, caller, page, async (tx, space) => {
      if (asked === null && (await latestHoldsHead(tx, page))) {
        throw new NoSnapshot();
      }
      const version = await takeIn(tx, caller, page, snap);
      return [version.number, space] as [number, string];
    });
  } catch (error) {
    if (error instanceof NoSnapshot) {
      return null;
    }
    throw error;
  }
  const [number, space] = taken;
  publishPage(state, page, space, "version");
  return number;
}

/**
 * Runs `f` in a transaction holding `page`'s row lock, `caller` allowed to edit it, with the page's space.
 * Commits when `f` resolves (Rust `locked` returned the transaction; the caller committed it).
 */
export async function locked<T>(
  state: AppState,
  caller: Caller,
  page: string,
  f: (tx: Tx, space: string) => Promise<T>,
): Promise<T> {
  return begin(state, async (tx) => {
    const access = await acl.pageForUpdateIn(tx, caller, page);
    access.require(Level.Edit);
    return f(tx, access.space_id);
  });
}

async function latestHoldsHead(tx: Tx, page: string): Promise<boolean> {
  const rows = await tx.unsafe(
    "SELECT v.content_json = p.content_json AND v.title = p.title " +
      "FROM omz.docs_pages p JOIN omz.docs_page_versions v ON v.page_id = p.id " +
      "WHERE p.id = $1 ORDER BY v.number DESC LIMIT 1",
    [page],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) {
    return false;
  }
  const same = Object.values(row)[0];
  return same === true;
}

export { mergeUpdatesV1 };

/** Inserts the snapshot of `page`'s head as it is in `tx` (whose caller holds the row lock). */
export async function takeIn(tx: Tx, caller: Caller, page: string, s: Snap): Promise<Version> {
  // The rows as the database sends them (`.raw()`): postgres.js would decode the hex on the event loop. The blocking
  // pool decodes and merges them (here when small). Each row comes in pieces of [`pieceBytes`] (`db/pieces.ts`).
  const [pieces, raw] = await fetched(
    tx,
    piecesSql(
      "SELECT row_number() OVER (ORDER BY x.o, x.seq) AS n, x.bytes FROM (" +
        "SELECT 0 AS o, 0::bigint AS seq, state AS bytes FROM omz.docs_page_state WHERE page_id = $1 " +
        'UNION ALL SELECT 1, u.seq, u."update" FROM omz.docs_page_updates u ' +
        "WHERE u.page_id = $1 AND u.seq > coalesce((SELECT seq FROM omz.docs_page_state WHERE page_id = $1), 0)) x",
      [],
      2,
    ),
    [page, pieceBytes()],
  );
  const rows = byRow(pieces, raw).map((r) => r.pieces);
  const size = raw.reduce((n, r) => n + r.byteLength, 0);
  const merged = await convert("mergeV1", size, { rows }, { transfer: raw.map((r) => r.buffer as ArrayBuffer) });
  if (!merged.ok) {
    throw OmzError.domain(
      409,
      "docs_state_unreadable",
      `the page's stored Yjs state cannot be read: ${merged.error}`,
      "Edit the page once to store a fresh state, then save the version again.",
    );
  }
  // The state as `bytea` input text made in the pool: postgres.js would hex-encode a large state on the event loop.
  // A large one goes ahead in pieces (`db/pieces.ts`).
  const params: unknown[] = [
    page,
    s.kind,
    s.label,
    byteaParam(tx, merged.bytea),
    caller.personId(),
    caller.apiKeyId(),
    caller.viaAgent(),
    s.restored_from,
  ];
  const a = await staged(tx, params, { 4: merged.bytea });
  const inserted = await tx.unsafe(
    "WITH n AS (INSERT INTO omz.docs_page_version_counters AS c (page_id, counter) " +
      "VALUES ($1, coalesce((SELECT max(number) FROM omz.docs_page_versions WHERE page_id = $1), 0) + 1) " +
      "ON CONFLICT (page_id) DO UPDATE SET counter = c.counter + 1 RETURNING counter), " +
      "v AS (INSERT INTO omz.docs_page_versions AS v (page_id, number, kind, label, title, content_json, state, " +
      "content_rev, author_id, api_key_id, via_agent, restored_from) " +
      `SELECT p.id, n.counter, $2, $3, p.title, p.content_json, ${a(4, "bytea")}, p.content_rev, $5, $6, $7, $8 ` +
      "FROM omz.docs_pages p, n WHERE p.id = $1 RETURNING v.*) " +
      `SELECT ${VERSION_COLUMNS} FROM v`,
    params as never,
  );
  return versionOf(one(inserted) as Record<string, unknown>);
}

/** A `named` snapshot of the page's current content, title and Yjs state (its stored state and later updates). */
export async function named(state: AppState, caller: Caller, page: string, name: string): Promise<Version> {
  const [version, space] = await locked(state, caller, page, async (tx, spaceId) => {
    const snap: Snap = { kind: "named", label: name, restored_from: null };
    const taken = await takeIn(tx, caller, page, snap);
    await audit(tx, caller, "docs.version_named", `page:${page}`, { number: taken.number });
    return [taken, spaceId] as [Version, string];
  });
  publishPage(state, page, space, "version");
  return version;
}

/** Takes the name off version `n` of `page`. The snapshot itself stays as it was. */
export async function unname(state: AppState, caller: Caller, page: string, n: number): Promise<Version> {
  const [version, space] = await locked(state, caller, page, async (tx, spaceId) => {
    const was = await tx.unsafe(
      "SELECT label FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2 FOR UPDATE",
      [page, n],
    );
    const found = was[0] as { label: string | null } | undefined;
    if (found === undefined) {
      throw OmzError.notFound("version");
    }
    const updated = await tx.unsafe(
      "UPDATE omz.docs_page_versions v SET label = NULL WHERE v.page_id = $1 AND v.number = $2 " +
        `RETURNING ${VERSION_COLUMNS}`,
      [page, n],
    );
    const row = one(updated) as Record<string, unknown>;
    if (found.label !== null) {
      await audit(tx, caller, "docs.version_unnamed", `page:${page}`, { label: found.label, number: n });
    }
    return [versionOf(row), spaceId] as [Version, string];
  });
  publishPage(state, page, space, "version");
  return version;
}
