//! Chrono serde output defines wire timestamps, represented with `Temporal`.
//!
//! PostgreSQL stores microseconds; JavaScript `Date` stores milliseconds.
//! `Db` formats each `timestamptz` column with [`chronoTimestamp`] before handlers receive it.
//! Timestamp strings bypass `Date` to preserve microseconds.
//! Handlers pass the formatted string through unchanged.

import { Temporal } from "temporal-polyfill";

import { formatUtc, isoYear, parseInstant, toDbNanos } from "./serde/chrono.ts";

/// PostgreSQL's ISO text (`2026-12-19 10:00:00.5+05`, ` BC`, years past 9999) as `Temporal` reads it.
function pgIso(pg: string): string {
  let text = pg.trim();
  const bc = text.endsWith(" BC");
  if (bc) text = text.slice(0, -3);
  text = text.replace(" ", "T").replace(/([+-]\d{2})(\d{2})?$/, (_m, h: string, m?: string) => `${h}:${m ?? "00"}`);
  const dash = text.indexOf("-");
  const year = Number(text.slice(0, dash));
  return isoYear(bc ? 1 - year : year) + text.slice(dash);
}

/// Nanoseconds of a PostgreSQL text; one without an offset is UTC.
function pgNanos(pg: string): bigint {
  const iso = pgIso(pg);
  try {
    return Temporal.Instant.from(iso).epochNanoseconds;
  } catch {
    return Temporal.PlainDateTime.from(iso).toZonedDateTime("UTC").epochNanoseconds;
  }
}

/// A PostgreSQL `timestamptz` in its text form (any `TimeZone` setting, ISO `DateStyle`) as chrono's
/// `DateTime<Utc>` serializes it: `2026-12-19T10:00:00.123456Z`. Fractions use 0, 3, 6 or 9 digits.
export function chronoTimestamp(pgText: string): string {
  return formatUtc(Temporal.Instant.from(pgIso(pgText)).epochNanoseconds);
}

/// A PostgreSQL `timestamp` (without time zone) as chrono's `NaiveDateTime` serializes it.
export function chronoNaive(pgText: string): string {
  return formatUtc(Temporal.PlainDateTime.from(pgIso(pgText)).toZonedDateTime("UTC").epochNanoseconds).slice(0, -1);
}

/// Nanoseconds of chrono's text (`FromStr`) or, failing that, PostgreSQL's.
function anyNanos(text: string): bigint {
  try {
    return parseInstant(text).ns;
  } catch {
    return pgNanos(text);
  }
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/// Chrono's `timestamp_nanos` returns nanoseconds since the epoch with exact precision.
/// Accepts chrono or PostgreSQL text.
/// Chrono text follows `DateTime<Utc>::from_str`, including any offset.
/// A leap second maps `23:59:60.5` to `00:00:00.5` on the next day.
/// Out-of-range values throw `RangeError` instead of triggering chrono's `timestamp_nanos` panic.
export function timestampNanos(text: string): bigint {
  const ns = anyNanos(text);
  if (ns < I64_MIN || ns > I64_MAX) throw new RangeError(`timestamp out of range for nanoseconds: ${text}`);
  return ns;
}

/// Microseconds since the epoch of a timestamp in chrono or PostgreSQL text, for comparisons and arithmetic.
export function timestampMicros(text: string): bigint {
  const ns = anyNanos(text);
  return ns / 1000n - (ns % 1000n < 0n ? 1n : 0n);
}

/// The chrono text of an instant given in microseconds since the epoch.
export function timestampFromMicros(micros: bigint): string {
  return formatUtc(micros * 1000n);
}

/// The chrono text of an instant given in nanoseconds since the epoch.
export function timestampFromNanos(nanos: bigint): string {
  return formatUtc(nanos);
}

/// `Utc::now()` in nanoseconds since the epoch (the wall clock).
export function nowNanos(): bigint {
  return Temporal.Now.instant().epochNanoseconds;
}

/// `Utc::now()` serialized directly by serde: chrono's `SecondsFormat::AutoSi`, so 0, 3, 6 or 9 fraction digits.
export function nowTimestamp(): string {
  return formatUtc(nowNanos());
}

/// `Utc::now()` as it reads back after a round trip through PostgreSQL: sqlx sent whole microseconds (truncated),
/// so 0, 3 or 6 fraction digits. Use it where Rust stored the time and answered with the stored value.
export function nowTimestampDb(): string {
  return formatUtc(toDbNanos(nowNanos()));
}

/// sqlx-postgres binds `DateTime<Utc>` as microseconds since 2000-01-01.
/// Values truncate toward zero, and leap seconds fold into the next second.
/// Chrono text from `datetime()` may use any offset and nanoseconds; PostgreSQL text is also accepted.
/// Use the returned value for database binds.
/// PostgreSQL rounds parsed nanosecond text; sqlx truncates it.
export function toDbPrecision(text: string): string {
  return formatUtc(toDbNanos(anyNanos(text)));
}

/// tracing-subscriber's timestamp of a log line: always six fraction digits.
export function logTimestamp(): string {
  return Temporal.Now.instant().toString({ fractionalSecondDigits: 6 });
}
