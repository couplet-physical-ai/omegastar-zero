import { randomUUIDv7 } from "bun";

import { OmzError } from "./error.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/// A fresh time-ordered (version 7) UUID, as `Uuid::now_v7()`.
export function newId(): string {
  return randomUUIDv7();
}

/// Whether `text` is a UUID in its hyphenated form.
export function isUuid(text: string): boolean {
  return UUID.test(text);
}

/// The version number of a hyphenated UUID, as `Uuid::get_version_num`.
export function uuidVersion(id: string): number {
  return Number.parseInt(id.charAt(14), 16);
}

/// Checks a client-supplied id: it must be a version 7 UUID, so ids sort by creation time.
/// `undefined` or `null` mints one. Returns the id lower-cased, as `Uuid` displays it.
export function requireV7(id: string | null | undefined): string {
  if (id === undefined || id === null) return newId();
  if (isUuid(id) && uuidVersion(id) === 7) return id.toLowerCase();
  throw OmzError.badRequest("invalid_id", "id must be a version 7 UUID");
}

/// The nil UUID, `Uuid::nil()`.
export const NIL_UUID = "00000000-0000-0000-0000-000000000000";
/// The max UUID, `Uuid::max()`.
export const MAX_UUID = "ffffffff-ffff-ffff-ffff-ffffffffffff";

/// `Uuid::from_u128(n)` in hyphenated form.
export function uuidFromU128(n: bigint): string {
  const hex = n.toString(16).padStart(32, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/// `Uuid::simple()`: 32 lower-case hex digits without hyphens.
export function uuidSimple(id: string): string {
  return id.replaceAll("-", "").toLowerCase();
}
