// Determines who may use and approve a connection.

import { type Actor, type AppState, nowTimestamp, OmzError, timestampMicros } from "../../core/index.ts";
import { rememberGroups, userGroups } from "../identity/index.ts";
import type { AccessLevel } from "./types.ts";

/// One grant's level and expiry (`timestamptz` as chrono text, `null` when it never expires).
export interface GrantAccess {
  level: string;
  expires_at: string | null;
}

const DIRECT_GRANTS =
  "SELECT level, expires_at FROM omz.connections_grants " +
  "WHERE connection_id = $1 AND target_kind = 'person' AND target_id = $2 " +
  "AND revoked_at IS NULL";
const GROUP_GRANTS =
  "SELECT level, expires_at FROM omz.connections_grants " +
  "WHERE connection_id = $1 AND target_kind = 'group' AND target_id = ANY($2) " +
  "AND revoked_at IS NULL";

/// The best level the actor's live grants (direct or through a group) give on the connection, or `null`.
export async function effectiveLevel(state: AppState, actor: Actor, connectionId: string): Promise<AccessLevel | null> {
  const person = actor.person();
  if (person === undefined) return null;
  const direct = await grantsFor(state, DIRECT_GRANTS, connectionId, person);
  const now = nowMicros();
  if (hasLevel(direct, "write", now)) return "write";
  const groups = await groupIds(state, person);
  const grouped = await grantsFor(state, GROUP_GRANTS, connectionId, uuidArray(state, groups));
  if (hasLevel(grouped, "write", now)) return "write";
  return hasLevel(direct, "read", now) || hasLevel(grouped, "read", now) ? "read" : null;
}

/// Whether the actor holds `required` on the connection; `write` also covers `read`.
/// `signal` is the caller's request signal: once it aborts (the client disconnected), the check stops at its next
/// await, as the dropped Rust future did, and throws its reason.
export async function hasAccess(
  state: AppState,
  actor: Actor,
  connectionId: string,
  required: AccessLevel,
  signal?: AbortSignal,
): Promise<boolean> {
  const person = actor.person();
  if (person === undefined) return false;
  const direct = await grantsFor(state, DIRECT_GRANTS, connectionId, person);
  signal?.throwIfAborted();
  const now = nowMicros();
  const hasDirect =
    required === "read"
      ? hasLevel(direct, "read", now) || hasLevel(direct, "write", now)
      : hasLevel(direct, "write", now);
  if (hasDirect) return true;
  const groups = await groupIds(state, person, signal);
  const grouped = await grantsFor(state, GROUP_GRANTS, connectionId, uuidArray(state, groups));
  signal?.throwIfAborted();
  return required === "read"
    ? hasLevel(grouped, "read", now) || hasLevel(grouped, "write", now)
    : hasLevel(grouped, "write", now);
}

/// Whether the actor may decide on requests for the connection: `connections:admin`, or a person or group
/// named as one of its approvers.
export async function isApprover(state: AppState, actor: Actor, connectionId: string): Promise<boolean> {
  if (actor.can("connections:admin")) return true;
  const person = actor.person();
  if (person === undefined) return false;
  const direct = await rows(
    state,
    "SELECT target_id FROM omz.connections_approvers " +
      "WHERE connection_id = $1 AND target_kind = 'person' AND target_id = $2",
    [connectionId, person],
  );
  if (direct.length > 0) return true;
  const groups = await groupIds(state, person);
  const grouped = await rows(
    state,
    "SELECT target_id FROM omz.connections_approvers " +
      "WHERE connection_id = $1 AND target_kind = 'group' AND target_id = ANY($2) LIMIT 1",
    [connectionId, uuidArray(state, groups)],
  );
  return grouped.length > 0;
}

/// The ids of the Keycloak groups `person` is a direct member of, from the cache every module shares.
/// Concurrent callers that miss the cache share one Keycloak read for the same person.
/// An aborted `signal` (the client disconnected) stops this caller only; the shared read goes on and fills the cache.
export async function groupIds(state: AppState, person: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  const groups = await untilAborted(userGroups(state, person), signal);
  return groups.map((group) => group.id);
}

/// `promise`, or the abort reason as soon as `signal` aborts.
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = (): void => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

/// Whether one of `grants` is at `level` and has not expired at `now` (microseconds since the epoch).
export function hasLevel(grants: readonly GrantAccess[], level: string, now: bigint): boolean {
  return grants.some(
    (grant) => grant.level === level && (grant.expires_at === null || timestampMicros(grant.expires_at) > now),
  );
}

/// Caches groups with the ids `groups` for `person`, as if Keycloak had just listed them (tests only in Rust).
export function cacheGroupsForTest(person: string, groups: string[]): Promise<void> {
  rememberGroups(person, groups.map((id) => ({ id, name: "", path: "", parent_id: null })));
  return Promise.resolve();
}

/// The person behind the request, or 401 `unauthorized`.
export function requirePerson(actor: Actor): string {
  const person = actor.person();
  if (person === undefined) throw OmzError.unauthorized();
  return person;
}

/// `Utc::now()` in microseconds, for comparisons with chrono timestamps.
function nowMicros(): bigint {
  return timestampMicros(nowTimestamp());
}

async function grantsFor(state: AppState, text: string, connectionId: string, target: unknown): Promise<GrantAccess[]> {
  const found = await rows(state, text, [connectionId, target]);
  return found.map((row) => ({ level: row["level"] as string, expires_at: (row["expires_at"] as string | null) ?? null }));
}

async function rows(state: AppState, text: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  const sql = state.db().sql;
  try {
    return [...(await sql.unsafe(text, params as never[]))] as Record<string, unknown>[];
  } catch (error) {
    throw OmzError.from(error);
  }
}

/// The `uuid` type oid; postgres.js binds `sql.array(ids, UUID)` as `uuid[]`, as sqlx binds a `Vec<Uuid>`.
const UUID = 2950;

function uuidArray(state: AppState, ids: string[]): unknown {
  return state.db().sql.array(ids, UUID);
}
