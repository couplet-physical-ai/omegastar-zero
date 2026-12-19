//! Timestamps on the wire, exactly as chrono's serde wrote them in the Rust server.
//!
//! PostgreSQL keeps microseconds; JS `Date` keeps milliseconds. Timestamps therefore never pass through
//! `Date` on their way to the wire: `Db` hands every `timestamptz` column over already formatted by
//! [`chronoTimestamp`], and handlers pass the string on unchanged.

import { formatUtc, parseInstant, toDbNanos } from "./serde/chrono.ts";

/// Seconds since the epoch plus the sub-second nanoseconds of one instant.
interface Instant {
  seconds: number;
  nanos: number;
}

const PG_TIMESTAMP =
  /^(\d{4,})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?|Z)?( BC)?$/;

function parse(text: string, naive: boolean): Instant {
  const m = PG_TIMESTAMP.exec(text.trim());
  if (m === null) throw new RangeError(`not a timestamp: ${text}`);
  const [, y, mo, d, h, mi, s, frac, sign, oh, om, os, bc] = m;
  let year = Number(y);
  if (bc !== undefined) year = 1 - year;
  const date = new Date(0);
  date.setUTCFullYear(year, Number(mo) - 1, Number(d));
  date.setUTCHours(Number(h), Number(mi), Number(s), 0);
  let seconds = Math.floor(date.getTime() / 1000);
  if (!naive && sign !== undefined) {
    const offset = Number(oh) * 3600 + Number(om ?? 0) * 60 + Number(os ?? 0);
    seconds -= sign === "+" ? offset : -offset;
  }
  const nanos = frac === undefined ? 0 : Number(frac.padEnd(9, "0"));
  return { seconds, nanos };
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

/// chrono's `NaiveDateTime` Debug text (what serde writes), without an offset.
function format({ seconds, nanos }: Instant): string {
  const date = new Date(seconds * 1000);
  const year = date.getUTCFullYear();
  const yearText = year >= 0 && year <= 9999 ? pad(year, 4) : `${year < 0 ? "-" : "+"}${pad(Math.abs(year), 4)}`;
  let text = `${yearText}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}T${pad(date.getUTCHours(), 2)}:${pad(date.getUTCMinutes(), 2)}:${pad(date.getUTCSeconds(), 2)}`;
  if (nanos !== 0) {
    if (nanos % 1_000_000 === 0) text += `.${pad(nanos / 1_000_000, 3)}`;
    else if (nanos % 1_000 === 0) text += `.${pad(nanos / 1_000, 6)}`;
    else text += `.${pad(nanos, 9)}`;
  }
  return text;
}

/// A PostgreSQL `timestamptz` in its text form (any `TimeZone` setting, ISO `DateStyle`) as chrono's
/// `DateTime<Utc>` serializes it: `2026-12-19T10:00:00.123456Z`. Fractions use 0, 3, 6 or 9 digits.
export function chronoTimestamp(pgText: string): string {
  return `${format(parse(pgText, false))}Z`;
}

/// A PostgreSQL `timestamp` (without time zone) as chrono's `NaiveDateTime` serializes it.
export function chronoNaive(pgText: string): string {
  return format(parse(pgText, true));
}

/// Microseconds since the epoch of a timestamp in chrono or PostgreSQL text, for comparisons and arithmetic.
export function timestampMicros(text: string): bigint {
  const { seconds, nanos } = parse(text.endsWith("Z") ? text.slice(0, -1) : text, text.endsWith("Z"));
  return BigInt(seconds) * 1_000_000n + BigInt(Math.floor(nanos / 1000));
}

/// The chrono text of an instant given in microseconds since the epoch.
export function timestampFromMicros(micros: bigint): string {
  const seconds = micros / 1_000_000n;
  let rest = micros % 1_000_000n;
  let whole = seconds;
  if (rest < 0n) {
    rest += 1_000_000n;
    whole -= 1n;
  }
  return `${format({ seconds: Number(whole), nanos: Number(rest) * 1000 })}Z`;
}

/// The chrono text of an instant given in nanoseconds since the epoch.
export function timestampFromNanos(nanos: bigint): string {
  let whole = nanos / 1_000_000_000n;
  let rest = nanos % 1_000_000_000n;
  if (rest < 0n) {
    rest += 1_000_000_000n;
    whole -= 1n;
  }
  return `${format({ seconds: Number(whole), nanos: Number(rest) })}Z`;
}

/// `process.hrtime` anchored to the wall clock. Re-anchored whenever the two drift apart by a millisecond or more
/// (the system clock was set, or NTP slewed it), so the result follows the wall clock as `CLOCK_REALTIME` does.
let anchor = BigInt(Date.now()) * 1_000_000n - process.hrtime.bigint();

/// `Utc::now()` in nanoseconds since the epoch: the wall clock, with the monotonic clock's digits below the
/// millisecond.
export function nowNanos(): bigint {
  const wall = BigInt(Date.now()) * 1_000_000n;
  const hr = process.hrtime.bigint();
  let now = anchor + hr;
  const drift = now - wall;
  if (drift >= 1_000_000n || drift < -1_000_000n) {
    anchor = wall - hr;
    now = wall;
  }
  return now;
}

/// `Utc::now()` serialized directly by serde: chrono's `SecondsFormat::AutoSi`, so 0, 3, 6 or 9 fraction digits.
export function nowTimestamp(): string {
  return timestampFromNanos(nowNanos());
}

/// `Utc::now()` as it reads back after a round trip through PostgreSQL: sqlx sent whole microseconds (truncated),
/// so 0, 3 or 6 fraction digits. Use it where Rust stored the time and answered with the stored value.
export function nowTimestampDb(): string {
  const nanos = nowNanos();
  return timestampFromNanos(nanos - (((nanos % 1000n) + 1000n) % 1000n));
}

/// A timestamp as it reads back after sqlx-postgres bound it as a `DateTime<Utc>`: microseconds since
/// 2000-01-01 truncated toward zero, a leap second (`:60`) folded into the next second. Takes chrono's text
/// (any offset, nanoseconds; what `datetime()` gives) or PostgreSQL's. Bind this, never a nanosecond text:
/// PostgreSQL rounds the text it parses, sqlx truncated.
export function toDbPrecision(text: string): string {
  let ns: bigint;
  try {
    ns = parseInstant(text).ns;
  } catch {
    const { seconds, nanos } = parse(text.endsWith("Z") ? text.slice(0, -1) : text, text.endsWith("Z"));
    ns = BigInt(seconds) * 1_000_000_000n + BigInt(nanos);
  }
  return formatUtc(toDbNanos(ns));
}

/// tracing-subscriber's timestamp of a log line: always six fraction digits.
export function logTimestamp(): string {
  const nanos = nowNanos();
  const seconds = nanos / 1_000_000_000n;
  const micros = (nanos % 1_000_000_000n) / 1000n;
  return `${format({ seconds: Number(seconds), nanos: 0 })}.${micros.toString().padStart(6, "0")}Z`;
}
