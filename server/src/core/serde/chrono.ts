//! chrono 0.4.45's text parsing for `DateTime<Utc>` (`FromStr`: relaxed RFC 3339) and `NaiveDate`, with its
//! `ParseError` texts.

const OUT_OF_RANGE = "input is out of range";
const IMPOSSIBLE = "no possible date and time matching input";
const INVALID = "input contains invalid characters";
const TOO_SHORT = "premature end of input";
const TOO_LONG = "trailing input";

/// A chrono `ParseError`; its message is chrono's `Display`.
export class ChronoError extends Error {}

function fail(text: string): never {
  throw new ChronoError(text);
}

const encoder = new TextEncoder();
const WHITE_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

/// A byte cursor over the UTF-8 text, as chrono slices `&str`.
class Cursor {
  i = 0;
  constructor(readonly b: Uint8Array) {}
  get len(): number {
    return this.b.length - this.i;
  }
  at(k = 0): number | undefined {
    return this.b[this.i + k];
  }
  /// The char at the cursor and its byte length.
  char(): [number, number] | undefined {
    const b0 = this.b[this.i];
    if (b0 === undefined) return undefined;
    if (b0 < 0x80) return [b0, 1];
    const n = b0 >= 0xf0 ? 4 : b0 >= 0xe0 ? 3 : 2;
    let cp = b0 & (0xff >> (n + 1));
    for (let k = 1; k < n; k++) cp = (cp << 6) | ((this.b[this.i + k] ?? 0) & 0x3f);
    return [cp, n];
  }
  /// `str::trim_start` (Unicode `White_Space`).
  trimStart(also?: (cp: number) => boolean): void {
    for (;;) {
      const c = this.char();
      if (c === undefined || !(WHITE_SPACE.has(c[0]) || (also?.(c[0]) ?? false))) return;
      this.i += c[1];
    }
  }
}

/// `scan::number(s, min, max)`.
function number(c: Cursor, min: number, max: number): bigint {
  if (c.len < min) fail(TOO_SHORT);
  let n = 0n;
  let k = 0;
  for (; k < max && k < c.len; k++) {
    const b = c.at(k) as number;
    if (b < 0x30 || b > 0x39) {
      if (k < min) fail(INVALID);
      c.i += k;
      return n;
    }
    n = n * 10n + BigInt(b - 0x30);
    if (n > 9_223_372_036_854_775_807n) fail(OUT_OF_RANGE);
  }
  c.i += k;
  return n;
}

function literal(c: Cursor, ch: number): void {
  if (c.len < 1) fail(TOO_SHORT);
  if (c.at() !== ch) fail(INVALID);
  c.i += 1;
}

interface Parsed {
  year?: number;
  month?: number;
  day?: number;
  hour?: number;
  minute?: number;
  second?: number;
  nanosecond?: number;
  offset?: number;
}

function inRange(v: bigint, min: number, max: number): number {
  if (v < BigInt(min) || v > BigInt(max)) fail(OUT_OF_RANGE);
  return Number(v);
}

function parseYear(c: Cursor, p: Parsed): void {
  c.trimStart();
  let v: bigint;
  if (c.at() === 0x2d) {
    c.i += 1;
    v = -number(c, 1, Number.MAX_SAFE_INTEGER);
  } else if (c.at() === 0x2b) {
    c.i += 1;
    v = number(c, 1, Number.MAX_SAFE_INTEGER);
  } else {
    v = number(c, 1, 4);
  }
  p.year = inRange(v, -2_147_483_648, 2_147_483_647);
}

function two(c: Cursor): bigint {
  c.trimStart();
  return number(c, 1, 2);
}

function parseDate(c: Cursor, p: Parsed): void {
  parseYear(c, p);
  c.trimStart();
  literal(c, 0x2d);
  p.month = inRange(two(c), 1, 12);
  c.trimStart();
  literal(c, 0x2d);
  p.day = inRange(two(c), 1, 31);
}

function parseTime(c: Cursor, p: Parsed): void {
  p.hour = inRange(two(c), 0, 23);
  c.trimStart();
  literal(c, 0x3a);
  p.minute = inRange(two(c), 0, 59);
  c.trimStart();
  literal(c, 0x3a);
  p.second = inRange(two(c), 0, 60);
  if (c.at() === 0x2e) {
    c.i += 1;
    const start = c.i;
    const v = number(c, 1, 9);
    const consumed = c.i - start;
    p.nanosecond = Number(v) * 10 ** (9 - consumed);
    while (c.at() !== undefined && (c.at() as number) >= 0x30 && (c.at() as number) <= 0x39) c.i += 1;
  }
  c.trimStart();
}

/// `scan::timezone_offset(s, colon_or_space, allow_zulu, !allow_missing_minutes, allow_tz_minus_sign)`.
function timezoneOffset(c: Cursor): number {
  const first = c.at();
  if (first === 0x5a || first === 0x7a) {
    c.i += 1;
    return 0;
  }
  const ch = c.char();
  let negative: boolean;
  if (ch === undefined) fail(TOO_SHORT);
  else if (ch[0] === 0x2b) negative = false;
  else if (ch[0] === 0x2d || ch[0] === 0x2212) negative = true;
  else fail(INVALID);
  c.i += ch[1];
  if (c.len < 2) fail(TOO_SHORT);
  const h1 = c.at(0) as number;
  const h2 = c.at(1) as number;
  if (h1 < 0x30 || h1 > 0x39 || h2 < 0x30 || h2 > 0x39) fail(INVALID);
  const hours = (h1 - 0x30) * 10 + (h2 - 0x30);
  c.i += 2;
  c.trimStart((cp) => cp === 0x3a);
  if (c.len < 2) fail(TOO_SHORT);
  const m1 = c.at(0) as number;
  const m2 = c.at(1) as number;
  let minutes: number;
  if (m1 >= 0x30 && m1 <= 0x35 && m2 >= 0x30 && m2 <= 0x39) minutes = (m1 - 0x30) * 10 + (m2 - 0x30);
  else if (m1 >= 0x36 && m1 <= 0x39 && m2 >= 0x30 && m2 <= 0x39) fail(OUT_OF_RANGE);
  else fail(INVALID);
  c.i += 2;
  const seconds = hours * 3600 + minutes * 60;
  return negative ? -seconds : seconds;
}

const MIN_YEAR = -262_143;
const MAX_YEAR = 262_142;

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, m: number): number {
  return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1] as number;
}

/// Days since 1970-01-01 of a proleptic Gregorian date.
function daysFromCivil(y: number, m: number, d: number): number {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = (m + 9) % 12;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

function civilFromDays(z: number): [number, number, number] {
  const zz = z + 719_468;
  const era = Math.floor(zz / 146_097);
  const doe = zz - era * 146_097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36_524) - Math.floor(doe / 146_096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

function naiveDate(p: Parsed): number {
  const { year, month, day } = p as Required<Parsed>;
  if (year < MIN_YEAR || year > MAX_YEAR || day > daysInMonth(year, month)) fail(OUT_OF_RANGE);
  return daysFromCivil(year, month, day);
}

function yearText(y: number): string {
  if (y >= 0 && y <= 9999) return String(y).padStart(4, "0");
  return `${y < 0 ? "-" : "+"}${String(Math.abs(y)).padStart(4, "0")}`;
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/// An instant chrono parsed: nanoseconds since 1970 in UTC, with a leap second folded into the next second as
/// arithmetic sees it (`23:59:60.5` is `00:00:00.5`), and whether it was a leap second (chrono keeps `:60`).
export interface Instant {
  ns: bigint;
  leap: boolean;
}

/// chrono's `DateTime<FixedOffset>::from_str` (relaxed RFC 3339) converted to UTC. Throws [`ChronoError`] with
/// chrono's text.
export function parseInstant(text: string): Instant {
  const c = new Cursor(encoder.encode(text));
  const p: Parsed = {};
  parseDate(c, p);
  const sep = c.at();
  if (sep === undefined) fail(TOO_SHORT);
  if (sep !== 0x74 && sep !== 0x54 && sep !== 0x20) fail(INVALID);
  c.i += 1;
  parseTime(c, p);
  c.trimStart();
  const a = c.at(0);
  const b = c.at(1);
  const d = c.at(2);
  if (c.len >= 3 && ((a ?? 0) | 0x20) === 0x75 && ((b ?? 0) | 0x20) === 0x74 && ((d ?? 0) | 0x20) === 0x63) {
    c.i += 3;
    p.offset = 0;
  } else {
    p.offset = timezoneOffset(c);
  }
  c.trimStart();
  if (c.len > 0) fail(TOO_LONG);
  // `to_datetime`: the date, then the time, then the offset, then the instant.
  const days = naiveDate(p);
  let second = p.second as number;
  let nano = p.nanosecond ?? 0;
  const leap = second === 60;
  if (leap) {
    second = 59;
    nano += 1_000_000_000;
  }
  if (Math.abs(p.offset) >= 86_400) fail(OUT_OF_RANGE);
  const local =
    BigInt(days) * DAY_NS +
    BigInt(((p.hour as number) * 60 + (p.minute as number)) * 60 + second) * 1_000_000_000n +
    BigInt(nano);
  const utc = local - BigInt(p.offset) * 1_000_000_000n;
  // The range check sees the leap second as second 59 (chrono's `NaiveTime` holds it there).
  const held = leap ? utc - 1_000_000_000n : utc;
  if (held < MIN_NS || held >= MAX_NS) fail(IMPOSSIBLE);
  return { ns: utc, leap };
}

const DAY_NS = 86_400_000_000_000n;
const MIN_NS = BigInt(daysFromCivil(MIN_YEAR, 1, 1)) * DAY_NS;
const MAX_NS = BigInt(daysFromCivil(MAX_YEAR, 12, 31) + 1) * DAY_NS;
const PG_EPOCH_NS = BigInt(daysFromCivil(2000, 1, 1)) * DAY_NS;

/// chrono's `DateTime<Utc>` from text (`FromStr`), written as serde writes it: UTC, every nanosecond kept
/// (fraction of 0, 3, 6 or 9 digits), a leap second kept as `:60`. Throws [`ChronoError`] with chrono's text.
export function parseDateTime(text: string): string {
  const { ns, leap } = parseInstant(text);
  return formatUtc(ns, leap);
}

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

/// chrono's text of a UTC instant in nanoseconds since 1970 (fraction of 0, 3, 6 or 9 digits). With `leap`,
/// `ns` is a folded leap second and is written as chrono writes it, `:60` (`23:59:60.500Z`).
export function formatUtc(ns: bigint, leap = false): string {
  const at = leap ? ns - 1_000_000_000n : ns;
  let days = at / DAY_NS;
  let rest = at % DAY_NS;
  if (rest < 0n) {
    rest += DAY_NS;
    days -= 1n;
  }
  const [y, m, d] = civilFromDays(Number(days));
  const secs = Number(rest / 1_000_000_000n);
  const frac = Number(rest % 1_000_000_000n);
  let fraction = "";
  if (frac !== 0) {
    if (frac % 1_000_000 === 0) fraction = `.${String(frac / 1_000_000).padStart(3, "0")}`;
    else if (frac % 1000 === 0) fraction = `.${String(frac / 1000).padStart(6, "0")}`;
    else fraction = `.${String(frac).padStart(9, "0")}`;
  }
  const hh = Math.floor(secs / 3600);
  const mm = Math.floor((secs % 3600) / 60);
  const ss = (secs % 60) + (leap ? 1 : 0);
  return `${yearText(y)}-${pad2(m)}-${pad2(d)}T${pad2(hh)}:${pad2(mm)}:${pad2(ss)}${fraction}Z`;
}

/// chrono's `NaiveDate` from text (`FromStr`), written back as `YYYY-MM-DD`. Throws [`ChronoError`].
export function parseNaiveDate(text: string): string {
  const c = new Cursor(encoder.encode(text));
  const p: Parsed = {};
  parseDate(c, p);
  c.trimStart();
  if (c.len > 0) fail(TOO_LONG);
  const [y, m, d] = civilFromDays(naiveDate(p));
  return `${yearText(y)}-${pad2(m)}-${pad2(d)}`;
}
