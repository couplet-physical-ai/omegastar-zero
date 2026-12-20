/**
 * Request schemas for Docs access data: [`GrantIn`] and serde `Uuid` readers such as [`nullable`].
 * They use core's serde layer (`uuid()`, `serde(…)`). This module depends only on zod, core, and `level.ts`.
 * That keeps schemas available during import cycles. `grants.ts` and `index.ts` re-export them.
 */
import { z } from "zod";

import { datetimeDb, parseUuid, serde, uuid } from "../../../core/index.ts";

import { type Level, LevelSchema } from "../level.ts";

/** A grant as a client sends it (`DocsGrantIn`); unknown fields are refused. */
export interface GrantIn {
  /** everyone | person:<uuid> | department:<uuid> | team:<uuid> | group:<uuid> | role:<name> */
  principal: string;
  level: Level;
}

/** `struct GrantIn` (`#[serde(deny_unknown_fields)]`). */
export const GrantIn = serde(
  z.strictObject({
    principal: z.string(),
    level: LevelSchema,
  }),
  { name: "GrantIn" },
);

/** [`GrantIn`]'s schema under a schema-looking name. */
export const GrantInSchema = GrantIn;

/**
 * Parses every form accepted by core's `uuid()` and `Uuid::parse_str`.
 * Returns lowercase hyphenated text, matching Rust's `Uuid` serialization.
 */
export function serdeUuid() {
  return uuid().transform((text) => parseUuid(text) as string);
}

/**
 * Rust `nullable` (`#[serde(default, deserialize_with = "nullable")] Option<Option<Uuid>>`): omitted is `undefined`
 * (keep), `null` is `null` (clear), a uuid is its lowercase hyphenated form.
 */
export function nullableUuid() {
  return serde(serdeUuid().nullish(), { doubleOption: true });
}

/** [`nullableUuid`] as a ready schema, under the Rust helper's name. */
export const nullable = nullableUuid();

/**
 * The keyset key `(DateTime<Utc>, Uuid)` of recent pages, stars and the trash
 * (`cursor_key::<(DateTime<Utc>, Uuid)>()`): the time as sqlx binds it (whole microseconds), the uuid lower-case
 * hyphenated.
 */
export const TimeUuidKey = z.tuple([datetimeDb(), serdeUuid()]);
