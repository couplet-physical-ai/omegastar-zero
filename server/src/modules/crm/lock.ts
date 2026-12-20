/**
 * One change to the CRM engine at a time, across every OMZ process on the server's database.
 *
 * During an update two OMZ processes overlap for a while.
 * The new one takes the sockets over while the old one drains, and both run the CRM's pass.
 * So an install, a pass, a remove or a purge holds PostgreSQL's session advisory lock for the CRM,
 * on a connection of its own.
 * A process that does not get the lock leaves the work to the one that has it.
 * The lock belongs to the connection, so a process that dies gives it back with its connection.
 */

import postgres from "postgres";

import { type AppState, clientOptions, logger, parsePgUrl } from "../../core/index.ts";

const log = logger("omz_crm::lock");

/** The CRM's advisory lock on the server's database: the bytes of "omzcrmlk". */
export const KEY = 0x6f6d_7a63_726d_6c6bn;

/** The lock, held until `release`. */
export interface Lock {
  /** Gives the lock back and closes its connection. A second call does nothing. */
  release(): Promise<void>;
}

/**
 * Takes the lock when no other session holds it, and never waits for it.
 * Answers `null` when another process, or another change in this one, has it.
 *
 * The lock lives on a connection of its own, opened as the server's pool opens its connections.
 * It is never one of the pool's, so it cannot stay behind on a pooled connection.
 * That connection never closes for being idle or old: an install holds the lock for minutes without a query.
 * If it breaks, the lock goes too.
 * The log says so.
 */
export async function tryLock(app: AppState, key: bigint = KEY): Promise<Lock | null> {
  let released = false;
  const sql = postgres({
    ...clientOptions(parsePgUrl(app.db().url())),
    max: 1,
    idle_timeout: 0,
    max_lifetime: 0,
    onclose: () => {
      if (!released) log.warn("the connection of the CRM lock closed, so another process may change the CRM now");
    },
  });
  let held = false;
  try {
    const rows = await sql.unsafe<{ held: boolean }[]>("SELECT pg_try_advisory_lock($1::bigint) AS held", [key.toString()]);
    held = rows[0]?.held === true;
  } finally {
    if (!held) {
      released = true;
      await sql.end({ timeout: 5 }).catch(() => undefined);
    }
  }
  if (!held) return null;
  return {
    async release(): Promise<void> {
      if (released) return;
      released = true;
      // The unlock answers once the lock is free.
      // Closing alone frees it only when the server sees the close.
      // On a broken connection the one connection reopens, unlocks nothing and closes.
      await sql.unsafe("SELECT pg_advisory_unlock($1::bigint)", [key.toString()]).catch(() => undefined);
      await sql.end({ timeout: 5 }).catch(() => undefined);
    },
  };
}
