/**
 * Path helpers for Docs routes. They adapt core's axum-compatible `Path<Uuid>` and `Path<String>` extractors.
 * They also use core's `Uuid::parse_str` to match handler inputs.
 */
import type { Context } from "hono";

import {
  describeUuidError,
  type OmzEnv,
  parseUuid as coreParseUuid,
  pathParam,
  pathUuid as corePathUuid,
} from "../../core/index.ts";

/**
 * `Uuid::parse_str` (simple, hyphenated, braced or URN form, any case): the lowercase hyphenated form, or the uuid
 * error text.
 */
export function parseUuid(value: string): { ok: true; uuid: string } | { ok: false; error: string } {
  const parsed = coreParseUuid(value);
  return typeof parsed === "string" ? { ok: true, uuid: parsed } : { ok: false, error: describeUuidError(parsed) };
}

/**
 * The path parameter `name` as a uuid, like axum's `Path<Uuid>`: a bad value answers
 * 400 "Invalid URL: Cannot parse `name` with value `v`: UUID parsing failed: …".
 */
export function pathUuid(c: Context, name: string): string {
  return corePathUuid(c as Context<OmzEnv>, name);
}

/** The path parameter `name` as a string, like axum's `Path<String>`. */
export function pathString(c: Context, name: string): string {
  return pathParam(c as Context<OmzEnv>, name);
}
