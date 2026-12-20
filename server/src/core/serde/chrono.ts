//! chrono 0.4.45's text forms on `Temporal`.
//! `DateTime<Utc>` (`FromStr`, relaxed RFC 3339) and `NaiveDate` (`FromStr`) come in, chrono's serde text goes out.
//! A shape gate keeps chrono's grammar and rewrites it to the RFC 9557 text `Temporal` reads.
//! That grammar has 1-digit fields, white space around separators, `UTC`, `±HHMM` and U+2212.
//! It also has more than 9 fraction digits, `:60` and years up to ±262,143.
//! Error texts are `Temporal`'s, or the gate's own.

import { Temporal } from "temporal-polyfill";

const INVALID = "not a valid date or time";
const OUT_OF_RANGE = "date or time out of range";

/// A date or time text chrono would refuse; the message is `Temporal`'s or the gate's.
export class ChronoError extends Error {}

const SECOND = 1_000_000_000n;
const MIN_YEAR = -262_143;
const MAX_YEAR = 262_142;
/// Rust's `White_Space` (what `str::trim_start` skips); JS `\s` differs (it has U+FEFF, lacks U+0085).
const WS = String.raw`\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const W = `[${WS}]*`;
const DATE = String.raw`${W}([+-]?)(\d+)${W}-${W}(\d{1,2})${W}-${W}(\d{1,2})`;
const DATE_TIME = new RegExp(
  String.raw`^${DATE}[Tt ]${W}(\d{1,2})${W}:${W}(\d{1,2})${W}:${W}(\d{1,2})(?:\.(\d+))?${W}(?:[Zz]|[Uu][Tt][Cc]|([+\-\u2212])(\d{2})[${WS}:]*(\d{2}))${W}$`,
);
const NAIVE_DATE = new RegExp(String.raw`^${DATE}${W}$`);
/// `%Y-%m-%d` of `parse_from_str`: white space only before each number.
const YMD = new RegExp(String.raw`^${W}(?:([+-])(\d+)|(\d{1,4}))-${W}(\d{1,2})-${W}(\d{1,2})$`);
/// `DateTime::parse_from_rfc3339`.
const RFC3339 = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:[Zz]|([+\-\u2212])(\d{2}):([0-5]\d))$/;

const pad = (text: string, width: number) => text.padStart(width, "0");

/// A year as `Temporal` reads it: four digits, or a sign and six.
export function isoYear(year: number): string {
  return year >= 0 && year <= 9999 ? pad(String(year), 4) : `${year < 0 ? "-" : "+"}${pad(String(Math.abs(year)), 6)}`;
}

/// `Temporal`'s ±YYYYYY years as chrono writes them (`+10000`, `-0001`).
const chronoYear = (text: string) => text.replace(/^([+-])0*(\d{4,})/, "$1$2");

function signedYear(sign: string | undefined, digits: string): number {
  const year = Number(digits) * (sign === "-" ? -1 : 1);
  if (year < MIN_YEAR || year > MAX_YEAR) throw new ChronoError(OUT_OF_RANGE);
  return year;
}

function instant(iso: string): bigint {
  try {
    return Temporal.Instant.from(iso).epochNanoseconds;
  } catch (error) {
    throw new ChronoError((error as Error).message);
  }
}

/// An instant chrono parsed, as nanoseconds since 1970 in UTC.
/// A leap second is folded into the next second as arithmetic sees it, so `23:59:60.5` is `00:00:00.5`.
/// `leap` says whether it was a leap second, which chrono keeps as `:60`.
export interface Instant {
  ns: bigint;
  leap: boolean;
}

const CHRONO_MIN = Temporal.Instant.from("-262143-01-01T00:00:00Z").epochNanoseconds;
const CHRONO_MAX = Temporal.Instant.from("+262143-01-01T00:00:00Z").epochNanoseconds;

/// chrono's `DateTime<FixedOffset>::from_str` (relaxed RFC 3339) converted to UTC. Throws [`ChronoError`].
export function parseInstant(text: string): Instant {
  const m = DATE_TIME.exec(text);
  if (m === null) throw new ChronoError(INVALID);
  const [, sign, y, mo, d, h, mi, s, frac, offSign, offH, offM] = m as unknown as string[];
  if (sign === "" && (y as string).length > 4) throw new ChronoError(INVALID);
  const year = signedYear(sign, y as string);
  const leap = s === "60";
  const offset = offSign === undefined ? "Z" : `${offSign === "+" ? "+" : "-"}${offH}:${offM}`;
  const fraction = frac === undefined ? "" : `.${frac.slice(0, 9)}`;
  const held = instant(
    `${isoYear(year)}-${pad(mo as string, 2)}-${pad(d as string, 2)}T${pad(h as string, 2)}:${pad(mi as string, 2)}:${leap ? "59" : pad(s as string, 2)}${fraction}${offset}`,
  );
  if (held < CHRONO_MIN || held >= CHRONO_MAX) throw new ChronoError(OUT_OF_RANGE);
  return { ns: leap ? held + SECOND : held, leap };
}

/// chrono's `DateTime<Utc>` from text (`FromStr`), written as serde writes it: UTC, every nanosecond kept
/// (fraction of 0, 3, 6 or 9 digits), a leap second kept as `:60`. Throws [`ChronoError`].
export function parseDateTime(text: string): string {
  const { ns, leap } = parseInstant(text);
  return formatUtc(ns, leap);
}

const PG_EPOCH_NS = 946_684_800n * SECOND;

/// The instant as sqlx-postgres binds a `DateTime<Utc>`: microseconds since 2000-01-01 truncated toward zero
/// (`(self - epoch).num_microseconds()`), a leap second already folded into the next second.
export function toDbNanos(ns: bigint): bigint {
  return PG_EPOCH_NS + ((ns - PG_EPOCH_NS) / 1000n) * 1000n;
}

/// [`parseDateTime`], then as PostgreSQL stores it through sqlx and gives it back: whole microseconds, a leap
/// second folded. Throws [`ChronoError`].
export function parseDateTimeDb(text: string): string {
  return formatUtc(toDbNanos(parseInstant(text).ns));
}

/// chrono's text of a UTC instant in nanoseconds since 1970 (`SecondsFormat::AutoSi`: 0, 3, 6 or 9 fraction
/// digits). With `leap`, `ns` is a folded leap second and is written as chrono writes it, `:60`.
export function formatUtc(ns: bigint, leap = false): string {
  const at = leap ? ns - SECOND : ns;
  const frac = Number(((at % SECOND) + SECOND) % SECOND);
  const digits = frac === 0 ? 0 : frac % 1_000_000 === 0 ? 3 : frac % 1000 === 0 ? 6 : 9;
  const text = chronoYear(Temporal.Instant.fromEpochNanoseconds(at).toString({ fractionalSecondDigits: digits }));
  return leap ? text.replace(/:59(?=[.Z])/, ":60") : text;
}

function plainDate(year: number, month: string, day: string): string {
  try {
    return chronoYear(Temporal.PlainDate.from({ year, month: Number(month), day: Number(day) }, { overflow: "reject" }).toString());
  } catch (error) {
    throw new ChronoError((error as Error).message);
  }
}

/// chrono's `NaiveDate` from text (`FromStr`), written back as `YYYY-MM-DD`. Throws [`ChronoError`].
export function parseNaiveDate(text: string): string {
  const m = NAIVE_DATE.exec(text);
  if (m === null) throw new ChronoError(INVALID);
  const [, sign, y, mo, d] = m as unknown as string[];
  if (sign === "" && (y as string).length > 4) throw new ChronoError(INVALID);
  return plainDate(signedYear(sign, y as string), mo as string, d as string);
}

/// `NaiveDate::parse_from_str(text, "%Y-%m-%d")`, written back as `YYYY-MM-DD`; `undefined` when chrono refuses
/// it. Stricter than [`parseNaiveDate`]: no white space after the day.
export function parseYmd(text: string): string | undefined {
  const m = YMD.exec(text);
  if (m === null) return undefined;
  try {
    return plainDate(signedYear(m[1], (m[2] ?? m[3]) as string), m[4] as string, m[5] as string);
  } catch {
    return undefined;
  }
}

/// `DateTime::parse_from_rfc3339(text)` in UTC, as serde writes it (like [`parseDateTime`]).
/// `undefined` when chrono refuses it.
/// Stricter than [`parseDateTime`]: fixed-width fields, `±HH:MM` or `Z`, no white space.
export function parseRfc3339Strict(text: string): string | undefined {
  const m = RFC3339.exec(text);
  if (m === null) return undefined;
  const [, y, mo, d, h, mi, s, frac, offSign, offH, offM] = m as unknown as string[];
  const leap = s === "60";
  const offset = offSign === undefined ? "Z" : `${offSign === "+" ? "+" : "-"}${offH}:${offM}`;
  try {
    const held = instant(`${y}-${mo}-${d}T${h}:${mi}:${leap ? "59" : s}${frac === undefined ? "" : `.${frac.slice(0, 9)}`}${offset}`);
    return formatUtc(leap ? held + SECOND : held, leap);
  } catch {
    return undefined;
  }
}
