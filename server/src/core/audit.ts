import type { Actor } from "./actor.ts";
import { type Executor, JSON_NULL } from "./db.ts";
import { OmzError } from "./error.ts";
import { newId } from "./ids.ts";

/// Appends an entry to `omz.audit_log` and returns its id.
/// Pass the transaction that made the change, so the change and its audit entry commit together.
export async function record(
  conn: Executor,
  actor: Actor,
  action: string,
  target: string,
  data: unknown,
): Promise<string> {
  const id = newId();
  try {
    await conn.unsafe(
      "INSERT INTO omz.audit_log (id, actor_kind, actor_id, action, target, data) VALUES ($1, $2, $3, $4, $5, $6)",
      [id, actor.kind(), actor.person() ?? null, action, target, jsonParam(conn, data)],
    );
  } catch (error) {
    throw OmzError.from(error);
  }
  return id;
}

/// A JSON value bound as `jsonb`, as sqlx binds `serde_json::Value`: `null` is JSON `null`, not SQL NULL.
/// Pass the value itself, never pre-stringified JSON text (that would be stored as a JSON string).
export function jsonParam(conn: Executor, value: unknown): never {
  return conn.json((value === null || value === undefined ? JSON_NULL : value) as never) as never;
}
