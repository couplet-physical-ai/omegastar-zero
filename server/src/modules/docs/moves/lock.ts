/**
 * One lock per space, taken first by every write that changes the tree (create under a parent, move, trash,
 * restore, delete forever, copy); content writes never take it. Also the bounded tree walks those writes use.
 */
import { OmzError, RowNotFound, sqlState, type AppState } from "../../../core/index.ts";

import type { Caller } from "../caller.ts";
import * as acl from "../db/acl.ts";
import { begin, type Tx } from "../db/index.ts";
import { pageNotFound, spaceNotFound } from "../error.ts";
import { MAX_DEPTH } from "../limits.ts";

/** Tries to lock a page's space before giving up (each retry means the page changed space meanwhile). */
const TRIES = 3;
/** Advisory-lock namespace of the docs tree locks (first key of `pg_advisory_xact_lock(int4, int4)`). */
const NAMESPACE = 0x0d0c_7ee0;
/** Bound on every statement of a tree write, the lock wait included. */
export const TREE_WRITE_TIMEOUT = "5s";
/** Bound on one statement that writes a whole subtree. */
export const BULK_TIMEOUT = "60s";
/** SQLSTATEs that mean "another tree write holds the lock": `query_canceled`, deadlock, lock timeout. */
const BUSY_STATES = ["57014", "40P01", "55P03"];

async function rows<T>(tx: Tx, sql: string, params: unknown[]): Promise<T[]> {
  return (await tx.unsafe(sql, params as never[])) as unknown as T[];
}

async function values<T>(tx: Tx, sql: string, params: unknown[]): Promise<T[]> {
  return (await tx.unsafe(sql, params as never[]).values()) as unknown as T[];
}

/**
 * Takes the tree locks of `spaces` (each once, in key order) until `tx` ends and bounds its statements.
 * `signal` (the request's) cancels a lock wait when the client goes away, as axum dropped the handler future.
 */
export async function lockSpaces(tx: Tx, spaces: string[], signal?: AbortSignal): Promise<void> {
  await bound(tx, TREE_WRITE_TIMEOUT);
  await tx.unsafe("SELECT set_config('lock_timeout', $1, true)", [TREE_WRITE_TIMEOUT]);
  for (const k of keySet(spaces)) {
    signal?.throwIfAborted();
    const wait = tx.unsafe("SELECT pg_advisory_xact_lock($1, $2)", [NAMESPACE, k]);
    const cancel = () => void wait.cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await wait;
    } catch (e) {
      throw busy(e);
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
}

/** Bounds the statements that follow in `tx`. */
export async function bound(tx: Tx, timeout: string): Promise<void> {
  await tx.unsafe("SELECT set_config('statement_timeout', $1, true)", [timeout]);
}

/** The SQLSTATE of a database error (`Error::Db(sqlx::Error::Database(_))`): raw postgres.js or an `OmzError` of kind `db`. */
function stateOf(e: unknown): string | undefined {
  return sqlState(e instanceof OmzError ? (e.kind === "db" ? e.cause : undefined) : e);
}

/** A statement cancelled by the bound, a deadlock victim or a lock timeout is the retryable `503 docs_tree_busy`. */
export function busy(e: unknown): unknown {
  const state = stateOf(e);
  return state !== undefined && BUSY_STATES.includes(state) ? treeBusy() : e;
}

/** `503 docs_tree_busy`: another tree write got in the way. */
export function treeBusy(): OmzError {
  return OmzError.domain(
    503,
    "docs_tree_busy",
    "another change to this space's page tree is in progress",
    "Retry in a second: tree changes in one space run one at a time.",
  );
}

/** `422 docs_tree_too_deep`: the change would nest a page deeper than `MAX_DEPTH` levels. */
export function tooDeep(): OmzError {
  return OmzError.domain(
    422,
    "docs_tree_too_deep",
    `pages nest at most ${MAX_DEPTH} levels deep`,
    "Pick a parent higher up the tree.",
  );
}

/**
 * Runs `fn` in a transaction while holding the tree locks for page `id`'s space and `other`.
 * Reads page access, including for trashed pages, while holding those locks.
 * Commits on success and rolls back on error. Hidden and unknown pages both return 404.
 * Aborting the request before commit rolls back the write and cancels a lock wait.
 */
export async function beginPage<T>(
  state: AppState,
  caller: Caller,
  id: string,
  other: string | null,
  fn: (tx: Tx, access: acl.PageAccess) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const seen: string[] = other === null ? [] : [other];
  for (let i = 0; i < TRIES; i += 1) {
    let retry = false;
    try {
      return await begin(state, async (tx) => {
        const found = await rows<{ space_id: string }>(
          tx,
          "SELECT space_id FROM omz.docs_pages WHERE id = $1",
          [id],
        );
        const space = found[0]?.space_id;
        if (space === undefined) {
          throw pageNotFound();
        }
        seen.push(space);
        await lockSpaces(tx, seen, signal);
        let access: acl.PageAccess;
        try {
          access = await acl.pageAnyIn(tx, caller, id);
        } catch (e) {
          throw busy(e);
        }
        if (!seen.includes(access.space_id)) {
          retry = true;
          throw new Error("docs tree lock retry");
        }
        const out = await fn(tx, access);
        signal?.throwIfAborted();
        return out;
      });
    } catch (e) {
      if (!retry) {
        throw e;
      }
    }
  }
  throw treeBusy();
}

/**
 * A transaction holding the tree locks of space `spaceKey` and of `other`, handed to `fn` with the caller's access
 * read under them. Commits when `fn` resolves, rolls back when it throws. `signal` as in [`beginPage`].
 */
export async function beginSpace<T>(
  state: AppState,
  caller: Caller,
  spaceKey: string,
  other: string | null,
  fn: (tx: Tx, access: acl.SpaceAccess) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (let i = 0; i < TRIES; i += 1) {
    let retry = false;
    try {
      return await begin(state, async (tx) => {
        const found = await rows<{ id: string }>(
          tx,
          "SELECT id FROM omz.docs_spaces WHERE key = omz.docs_space_key($1) AND deleted_at IS NULL",
          [spaceKey],
        );
        const space = found[0]?.id;
        if (space === undefined) {
          throw spaceNotFound();
        }
        await lockSpaces(tx, other === null ? [space] : [space, other], signal);
        let access: acl.SpaceAccess;
        try {
          access = await acl.spaceIn(tx, caller, spaceKey);
        } catch (e) {
          throw busy(e);
        }
        if (access.space_id !== space) {
          retry = true;
          throw new Error("docs tree lock retry");
        }
        const out = await fn(tx, access);
        signal?.throwIfAborted();
        return out;
      });
    } catch (e) {
      if (!retry) {
        throw e;
      }
    }
  }
  throw treeBusy();
}

/** The advisory-lock keys of `spaces`, sorted, each once. */
export function keySet(spaces: string[]): number[] {
  const keys = [...new Set(spaces.map(key))];
  keys.sort((a, b) => a - b);
  return keys;
}

/** A space's lock key: its 128 bits folded to 32 by XOR, read as a signed int4. */
export function key(space: string): number {
  const b = BigInt(`0x${space.replaceAll("-", "")}`);
  const folded = (b ^ (b >> 32n) ^ (b >> 64n) ^ (b >> 96n)) & 0xffff_ffffn;
  return Number(BigInt.asIntN(32, folded));
}

/** Which children a downward walk enters (the start page is always included). */
export type Below = "All" | "Live" | "Inheriting";
export const Below = {
  /** Every page, trashed or not. */
  All: "All",
  /** Pages not in the trash. */
  Live: "Live",
  /** Pages that are not restricted themselves (access inheritance). */
  Inheriting: "Inheriting",
} as const;

/** A subtree: its page ids (start first) and how many levels it spans below the start. */
export interface Walk {
  ids: string[];
  height: number;
}

/** The pages under `page` (itself first) the walk `below` enters. */
export async function down(tx: Tx, page: string, below: Below): Promise<Walk> {
  const found = await values<[string, number]>(
    tx,
    "WITH RECURSIVE sub AS ( SELECT id, 0 AS depth FROM omz.docs_pages WHERE id = $1 UNION ALL SELECT c.id, sub.depth + 1 FROM omz.docs_pages c JOIN sub ON c.parent_id = sub.id WHERE sub.depth < $2 AND (NOT $3 OR c.deleted_at IS NULL) AND (NOT $4 OR NOT c.own_acl)) SELECT id, depth FROM sub ORDER BY depth, id",
    [page, MAX_DEPTH, below === Below.Live, below === Below.Inheriting],
  );
  return walked(found);
}

/** The walk of `rows` (id, depth), refused when it reaches the depth bound. */
export function walked(found: [string, number][]): Walk {
  const height = found.reduce((m, r) => Math.max(m, r[1]), 0);
  if (height >= MAX_DEPTH) {
    throw tooDeep();
  }
  return { ids: found.map((r) => r[0]), height };
}

/** Where `parent` sits: whether `page` is `parent` or one of its ancestors, and how many ancestors `parent` has. */
export async function up(tx: Tx, parent: string, page: string | null): Promise<[boolean, number]> {
  const found = await values<[boolean, number]>(
    tx,
    "WITH RECURSIVE up AS ( SELECT id, parent_id, 0 AS depth FROM omz.docs_pages WHERE id = $1 UNION ALL SELECT p.id, p.parent_id, up.depth + 1 FROM omz.docs_pages p JOIN up ON p.id = up.parent_id WHERE up.depth < $2) SELECT coalesce(bool_or(id = $3), false), coalesce(max(depth), 0) FROM up",
    [parent, MAX_DEPTH, page],
  );
  const row = found[0];
  if (row === undefined) {
    throw OmzError.db(new RowNotFound());
  }
  return [row[0], row[1]];
}

/** Refuses a page `height` levels tall placed under a parent with `parentDepth` ancestors (null = top level). */
export function fits(parentDepth: number | null, height: number): void {
  const depth = parentDepth === null ? 0 : parentDepth + 1;
  if (depth + height >= MAX_DEPTH) {
    throw tooDeep();
  }
}

/** Refuses a subtree `height` levels tall placed under `parent` when it would nest too deep. */
export async function fitsUnder(tx: Tx, parent: string | null, height: number): Promise<void> {
  if (parent === null) {
    fits(null, height);
    return;
  }
  fits((await up(tx, parent, null))[1], height);
}

/** Sets `aclId` on `page` and every descendant that is not itself restricted; returns the pages walked. */
export async function inherit(tx: Tx, page: string, aclId: string): Promise<string[]> {
  const walk = await down(tx, page, Below.Inheriting);
  await bound(tx, BULK_TIMEOUT);
  await tx.unsafe(
    "UPDATE omz.docs_pages SET acl_id = $2 WHERE id = ANY($1) AND acl_id IS DISTINCT FROM $2",
    [walk.ids, aclId] as never[],
  );
  await bound(tx, TREE_WRITE_TIMEOUT);
  return walk.ids;
}
