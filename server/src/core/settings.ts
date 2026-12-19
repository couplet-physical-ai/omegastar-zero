import type { z } from "zod";

import { jsonParam } from "./audit.ts";
import type { Executor } from "./db.ts";
import { OmzError } from "./error.ts";
import { deserializeValue } from "./serde/index.ts";

/// Set to `true` by setup once the first admin exists; the server then starts in ready mode.
export const SETUP_COMPLETE = "setup.complete";

/// Reads the JSON value stored under `key` in `omz.settings`; `undefined` when unset.
/// With a zod schema (the Rust `T`), the stored value goes through `serde_json::from_value::<T>` exactly
/// ([`deserializeValue`]); a mismatch is a 500 `internal_error`, as the serde failure was in Rust.
/// With a function, `check` validates the stored value instead (a zod schema's `parse` works).
export async function get<S extends z.ZodType>(conn: Executor, key: string, schema: S): Promise<z.output<S> | undefined>;
export async function get<T>(conn: Executor, key: string, check?: (value: unknown) => T): Promise<T | undefined>;
export async function get(
  conn: Executor,
  key: string,
  check?: ((value: unknown) => unknown) | z.ZodType,
): Promise<unknown> {
  let rows: readonly { value: unknown }[];
  try {
    rows = (await conn.unsafe("SELECT value FROM omz.settings WHERE key = $1", [key])) as unknown as {
      value: unknown;
    }[];
  } catch (error) {
    throw OmzError.from(error);
  }
  const row = rows[0];
  if (row === undefined) return undefined;
  if (check === undefined) return row.value;
  try {
    return typeof check === "function" ? check(row.value) : deserializeValue(row.value, check);
  } catch (error) {
    throw OmzError.json(error);
  }
}

/// Stores `value` as JSON under `key`, replacing what was there.
export async function set(conn: Executor, key: string, value: unknown): Promise<void> {
  try {
    await conn.unsafe(
      "INSERT INTO omz.settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()",
      [key, jsonParam(conn, value)],
    );
  } catch (error) {
    throw OmzError.from(error);
  }
}
