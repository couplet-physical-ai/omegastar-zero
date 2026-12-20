/**
 * Docs transactions and their audit rows, plus the access decisions ([`acl`]) and access list rows ([`grants`])
 * every route reads and writes through.
 */
import { type AppState, audit as coreAudit, OmzError, type Tx as CoreTx } from "../../../core/index.ts";

import type { Caller } from "../caller.ts";

// The serde `Uuid` readers live in the leaf `schemas.ts`, so cyclic importers can use them while they load.
export { nullable, nullableUuid, serdeUuid } from "./schemas.ts";
export * as acl from "./acl.ts";
export * as grants from "./grants.ts";

/** A docs transaction. */
export type Tx = CoreTx;

/**
 * How long a docs write waits for a row lock before failing.
 * One held row never parks a request behind a whole batch.
 */
export const LOCK_TIMEOUT = "3s";

/**
 * A write transaction whose row-lock waits end after [`LOCK_TIMEOUT`]: `fn` runs inside it; the transaction commits
 * when `fn` resolves and rolls back when it throws (the error is rethrown).
 */
export async function begin<T>(state: AppState, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = state.db().sql;
  try {
    return (await sql.begin(async (tx) => {
      await tx.unsafe("SELECT set_config('lock_timeout', $1, true)", [LOCK_TIMEOUT]);
      return await fn(tx as unknown as Tx);
    })) as T;
  } catch (error) {
    throw toOmz(error);
  }
}

/**
 * A read-only REPEATABLE READ transaction: an access decision and the rows read after it see one moment.
 * `fn` runs inside it; nothing it reads is written, so ending it either way is the same.
 */
export async function snapshot<T>(state: AppState, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const sql = state.db().sql;
  try {
    return (await sql.begin("ISOLATION LEVEL REPEATABLE READ, READ ONLY", (tx) => fn(tx as unknown as Tx))) as T;
  } catch (error) {
    throw toOmz(error);
  }
}

// Callback errors pass through unchanged. Database errors from BEGIN, set_config, or COMMIT become `OmzError.db`.
function toOmz(error: unknown): unknown {
  if (error instanceof OmzError) return error;
  const mapped = OmzError.from(error);
  return mapped.kind === "db" ? mapped : error;
}

/**
 * Appends `action` on `target`, such as `page:<id>`, to the audit log inside `tx`.
 * `data` gains `api_key_id` when the caller came with an API key,
 * and `via_agent` when an agent made the request through MCP.
 */
export async function audit(
  tx: Tx,
  caller: Caller,
  action: string,
  target: string,
  data: Record<string, unknown>,
): Promise<string> {
  const out: Record<string, unknown> = { ...data };
  const key = caller.apiKeyId();
  if (key !== null) out["api_key_id"] = key;
  if (caller.viaAgent()) out["via_agent"] = true;
  return coreAudit.record(tx, caller.actor(), action, target, sortedObject(out));
}

// serde_json's `Map` is a BTreeMap: keys in byte order.
function sortedObject(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(data).toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    out[key] = data[key];
  }
  return out;
}
