// Quiet hours use the window's own IANA time zone.
//
// KEEP (v0.2.5 data): jiff's `TimeZone::get` reads system TZif files from `$TZDIR` first, then the directories below.
// It matches names without ASCII case and always recognizes `UTC` and `Etc/Unknown`.
// No library matches zones and offsets for all 600 names. Intl matches 584/600; the best system-file reader
// matches 398/600. See REPORT.md §13d and /data/omz/v03/scratch/quiet-intl/check.ts.
// Direct TZif reads match jiff's system zone database coverage.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { OmzError } from "../../core/index.ts";
import type { QuietHours } from "./model.ts";

/**
 * Converts `HH:MM` to minutes after midnight. This follows `jiff::civil::Time::new`, which parses each side
 * from exactly two UTF-8 bytes using `str::parse::<i8>()`: two ASCII digits or a sign and one digit.
 */
function clock(text: string): number | null {
  const match = /^([+-][0-9]|[0-9]{2}):([+-][0-9]|[0-9]{2})$/.exec(text);
  if (match === null) {
    return null;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 ? hour * 60 + minute : null;
}

/**
 * Passes when both times are `HH:MM` and the zone is a known IANA name.
 * Else throws `invalid_quiet_hours`, naming each wrong one in `error.fields` as `quiet_hours.start`,
 * `quiet_hours.end` or `quiet_hours.tz`.
 */
export function check(quiet: QuietHours): void {
  const time = "Use a time as HH:MM, such as 22:00";
  // In key order, as the Rust `BTreeMap`.
  const wrong: [string, boolean, string][] = [
    ["quiet_hours.end", clock(quiet.end) === null, time],
    ["quiet_hours.start", clock(quiet.start) === null, time],
    ["quiet_hours.tz", timeZone(quiet.tz) === null, "Use a time zone such as Europe/Berlin"],
  ];
  const named = wrong.filter(([, isWrong]) => isWrong);
  if (named.length === 0) {
    return;
  }
  throw OmzError.invalid(
    "invalid_quiet_hours",
    "quiet hours need start and end as HH:MM and an IANA time zone",
    Object.fromEntries(named.map(([field, , message]) => [field, message])),
  );
}

/**
 * Whether `now` falls inside the quiet window, read in the window's own time zone.
 * A window whose end is before its start runs over midnight; equal times make no window.
 */
export function active(quiet: QuietHours, now: Date | number): boolean {
  const start = clock(quiet.start);
  const end = clock(quiet.end);
  const zone = timeZone(quiet.tz);
  if (start === null || end === null || zone === null) {
    return false;
  }
  const millis = typeof now === "number" ? now : now.getTime();
  const local = millis + offsetAt(zone, millis / 1000) * 1000;
  // Milliseconds after local midnight; the window bounds are whole minutes.
  const time = ((local % DAY_MS) + DAY_MS) % DAY_MS;
  const from = start * 60_000;
  const to = end * 60_000;
  return start <= end ? from <= time && time < to : time >= from || time < to;
}

const DAY_MS = 86_400_000;

// The time zone database, as jiff reads it

/** Transitions (Unix seconds, the first a dummy at -∞), the offset after each, and the footer's TZ rule. */
interface Zone {
  transitions: number[];
  offsets: number[];
  posix: Posix | null;
}

const UTC_ZONE: Zone = { transitions: [Number.NEGATIVE_INFINITY], offsets: [0], posix: null };
const ZONEINFO_DIRECTORIES = ["/usr/share/zoneinfo", "/usr/share/lib/zoneinfo", "/etc/zoneinfo"];
/** How long jiff trusts its list of names and a loaded zone before looking at the files again. */
const TTL_MS = 5 * 60 * 1000;

let names: { byLowerName: Map<string, string>; loadedAt: number } | null = null;
const zones = new Map<string, { zone: Zone | null; loadedAt: number }>();

/** The zone named `name`, or `null` where jiff's `TimeZone::get` fails. */
function timeZone(name: string): Zone | null {
  const lower = asciiLower(name);
  if (lower === "utc" || lower === "etc/unknown") {
    return UTC_ZONE;
  }
  // A miss looks at the directory again once the list is older than the TTL.
  const path = zoneNames(false).get(lower) ?? zoneNames(true).get(lower);
  if (path === undefined) {
    return null;
  }
  const now = Date.now();
  const cached = zones.get(path);
  if (cached !== undefined && now - cached.loadedAt < TTL_MS) {
    return cached.zone;
  }
  let zone: Zone | null;
  try {
    zone = parseTzif(new Uint8Array(readFileSync(path)));
  } catch {
    zone = null;
  }
  zones.set(path, { zone, loadedAt: now });
  return zone;
}

/** ASCII only: `toLowerCase` also folds e.g. U+212A KELVIN SIGN to `k`, which jiff does not. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function zoneNames(refresh: boolean): Map<string, string> {
  const now = Date.now();
  if (names === null || (refresh && now - names.loadedAt >= TTL_MS)) {
    const tzdir = process.env.TZDIR;
    let byLowerName = new Map<string, string>();
    for (const dir of tzdir ? [tzdir, ...ZONEINFO_DIRECTORIES] : ZONEINFO_DIRECTORIES) {
      const found = walk(dir);
      if (found !== null) {
        byLowerName = found;
        break;
      }
    }
    names = { byLowerName, loadedAt: now };
  }
  return names.byLowerName;
}

/**
 * Maps files under `start` by lower-case name. Symbolic links count as files.
 * Skips top-level `posix/` and `right/` directories. The first file found wins.
 * Returns `null` if `start` cannot be read or has no file, so jiff tries the next directory.
 */
function walk(start: string): Map<string, string> | null {
  const found = new Map<string, string>();
  const stack = [{ dir: start, prefix: "" }];
  for (let next = stack.pop(); next !== undefined; next = stack.pop()) {
    const { dir, prefix } = next;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      if (prefix === "") {
        return null;
      }
      continue;
    }
    for (const entry of entries) {
      const name = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (!entry.isDirectory()) {
        const lower = asciiLower(name);
        if (!found.has(lower)) {
          found.set(lower, join(dir, entry.name));
        }
      } else if (prefix !== "" || (entry.name !== "posix" && entry.name !== "right")) {
        stack.push({ dir: join(dir, entry.name), prefix: name });
      }
    }
  }
  return found.size === 0 ? null : found;
}

/** The UTC offset in seconds at `seconds` (Unix time), as jiff's `TimeZone::to_offset`. */
function offsetAt(zone: Zone, seconds: number): number {
  const { transitions, offsets } = zone;
  // Binary search for the last transition at or before `seconds`; the dummy first one is -∞.
  let low = 0;
  let high = transitions.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if ((transitions[mid] as number) <= seconds) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // On or after the last transition, the footer's TZ rule decides.
  if (low < transitions.length - 1 || zone.posix === null) {
    return offsets[low] as number;
  }
  return posixOffset(zone.posix, seconds);
}

// TZif (RFC 8536)

interface Header {
  version: number;
  isutcnt: number;
  isstdcnt: number;
  leapcnt: number;
  timecnt: number;
  typecnt: number;
  charcnt: number;
}

function header(bytes: Uint8Array, at: number): Header | null {
  if (bytes.length - at < 44) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset + at, 44);
  if (view.getUint32(0) !== 0x545a6966 /* "TZif" */) {
    return null;
  }
  const [isutcnt, isstdcnt, leapcnt, timecnt, typecnt, charcnt] = [20, 24, 28, 32, 36, 40].map((o) =>
    view.getUint32(o),
  ) as [number, number, number, number, number, number];
  if (typecnt < 1 || charcnt < 1 || ![0, typecnt].includes(isutcnt) || ![0, typecnt].includes(isstdcnt)) {
    return null;
  }
  return { version: view.getUint8(4), isutcnt, isstdcnt, leapcnt, timecnt, typecnt, charcnt };
}

function blockLength(h: Header, timeSize: number): number {
  return (
    h.timecnt * timeSize + h.timecnt + h.typecnt * 6 + h.charcnt + h.leapcnt * (timeSize + 4) + h.isstdcnt + h.isutcnt
  );
}

/** A TZif file as a zone, or `null` where jiff refuses it. */
function parseTzif(bytes: Uint8Array): Zone | null {
  const first = header(bytes, 0);
  if (first === null) {
    return null;
  }
  if (first.version === 0) {
    return block(bytes, 44, first, 4, false);
  }
  const second = 44 + blockLength(first, 4);
  const h = second > bytes.length ? null : header(bytes, second);
  return h === null ? null : block(bytes, second + 44, h, 8, true);
}

function block(bytes: Uint8Array, at: number, h: Header, timeSize: number, footer: boolean): Zone | null {
  const end = at + blockLength(h, timeSize);
  if (end > bytes.length) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const transitions: number[] = [Number.NEGATIVE_INFINITY];
  let pos = at;
  for (let i = 0; i < h.timecnt; i += 1, pos += timeSize) {
    transitions.push(timeSize === 4 ? view.getInt32(pos) : Number(view.getBigInt64(pos)));
  }
  const typeIndexes = [0, ...bytes.subarray(pos, pos + h.timecnt)];
  if (typeIndexes.some((index) => index >= h.typecnt)) {
    return null;
  }
  pos += h.timecnt;
  const typeOffsets: number[] = [];
  const chars = bytes.subarray(pos + h.typecnt * 6, pos + h.typecnt * 6 + h.charcnt);
  for (let i = 0; i < h.typecnt; i += 1, pos += 6) {
    const offset = view.getInt32(pos);
    const designation = bytes[pos + 5] as number;
    // jiff's `Offset` range; each designation must be a NUL-terminated string in the character block.
    if (offset < -93_599 || offset > 93_599 || designation >= chars.length || chars.indexOf(0, designation) === -1) {
      return null;
    }
    typeOffsets.push(offset);
  }
  let posix: Posix | null = null;
  if (footer) {
    const rest = bytes.subarray(end + 1, end + 1 + 1024);
    const newline = rest.indexOf(0x0a);
    if (bytes[end] !== 0x0a || newline === -1) {
      return null;
    }
    const text = Buffer.from(rest.subarray(0, newline)).toString("latin1");
    if (text !== "") {
      posix = parsePosix(text);
      if (posix === null) {
        return null;
      }
    }
  }
  return { transitions, offsets: typeIndexes.map((index) => typeOffsets[index] as number), posix };
}

// POSIX TZ strings with the IANA v3+ extensions, as in a TZif footer

/** A day rule: `Jn` (1..=365, no leap day), `n` (0..=365) or `Mm.w.d`. */
type Day =
  | { kind: "julian_one"; day: number }
  | { kind: "julian_zero"; day: number }
  | { kind: "weekday_of_month"; month: number; week: number; weekday: number };

/** A day rule and its time: seconds after local midnight, which may be negative or past a day (v3+). */
interface DayTime {
  day: Day;
  time: number;
}

interface Posix {
  /** Seconds east of UTC. */
  stdOffset: number;
  dst: { offset: number; start: DayTime; end: DayTime } | null;
}

const ABBREVIATION = /<[A-Za-z0-9+-]{3,}>|[A-Za-z]{3,}/y;
/** `[+-]hh[:mm[:ss]]`; a colon without two digits after it is refused below. */
const HMS2 = /([+-]?)([0-9]{1,2})(:[0-9]{0,2})?(:[0-9]{0,2})?/y;
const HMS3 = /([+-]?)([0-9]{1,3})(:[0-9]{0,2})?(:[0-9]{0,2})?/y;
const DAY = /J([0-9]{1,3})|([0-9]{1,3})|M([0-9]{1,2})\.([0-9])\.([0-9])/y;

function parsePosix(text: string): Posix | null {
  let pos = 0;
  const take = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    if (match !== null) {
      pos = pattern.lastIndex;
    }
    return match;
  };
  /** Signed seconds of `[+-]hh[:mm[:ss]]` with `hh` at most `maxHour`. */
  const hms = (pattern: RegExp, maxHour: number): number | null => {
    const match = take(pattern);
    if (match === null) {
      return null;
    }
    const [, sign, hour, minute = ":00", second = ":00"] = match;
    const [m, s] = [Number(minute.slice(1)), Number(second.slice(1))];
    if (Number(hour) > maxHour || minute.length !== 3 || second.length !== 3 || m > 59 || s > 59) {
      return null;
    }
    return (sign === "-" ? -1 : 1) * (Number(hour) * 3600 + m * 60 + s);
  };
  /** A POSIX offset (west positive), as seconds east of UTC. */
  const offset = (): number | null => {
    const west = hms(HMS2, 24);
    return west === null ? null : -west;
  };
  const dayTime = (): DayTime | null => {
    const match = take(DAY);
    if (match === null) {
      return null;
    }
    const [, julianOne, julianZero, month, week, weekday] = match.map(Number);
    let day: Day;
    if (match[1] !== undefined) {
      day = { kind: "julian_one", day: julianOne as number };
    } else if (match[2] !== undefined) {
      day = { kind: "julian_zero", day: julianZero as number };
    } else {
      day = { kind: "weekday_of_month", month: month as number, week: week as number, weekday: weekday as number };
    }
    const valid =
      day.kind === "julian_one"
        ? day.day >= 1 && day.day <= 365
        : day.kind === "julian_zero"
          ? day.day <= 365
          : day.month >= 1 && day.month <= 12 && day.week >= 1 && day.week <= 5 && day.weekday <= 6;
    if (!valid) {
      return null;
    }
    const time = take(/\//y) === null ? 2 * 3600 : hms(HMS3, 167);
    return time === null ? null : { day, time };
  };

  if (take(ABBREVIATION) === null) {
    return null;
  }
  const stdOffset = offset();
  if (stdOffset === null) {
    return null;
  }
  if (pos === text.length) {
    return { stdOffset, dst: null };
  }
  if (take(ABBREVIATION) === null || pos === text.length) {
    return null;
  }
  let dstOffset: number | null = stdOffset + 3600;
  if (text[pos] !== ",") {
    dstOffset = offset();
  }
  if (dstOffset === null || take(/,/y) === null) {
    return null;
  }
  const start = dayTime();
  if (start === null || take(/,/y) === null) {
    return null;
  }
  const end = dayTime();
  if (end === null || pos !== text.length) {
    return null;
  }
  return { stdOffset, dst: { offset: dstOffset, start, end } };
}

/** Days since 1970-01-01 of `year-month-day`; days and months past the end roll over. */
function days(year: number, month: number, day: number): number {
  return new Date(0).setUTCFullYear(year, month - 1, day) / DAY_MS;
}

/** The weekday of a day since the epoch, Sunday 0. */
function weekdayOf(day: number): number {
  return new Date(day * DAY_MS).getUTCDay();
}

/** The date of a day rule in `year`, as days since the epoch; `null` for day 365 of a common year. */
function ruleDate(day: Day, year: number): number | null {
  const leap = days(year, 2, 29) !== days(year, 3, 1);
  switch (day.kind) {
    case "julian_one":
      return days(year, 1, day.day) + (leap && day.day >= 60 ? 1 : 0);
    case "julian_zero":
      return day.day === 365 && !leap ? null : days(year, 1, day.day + 1);
    case "weekday_of_month": {
      if (day.week === 5) {
        const last = days(year, day.month + 1, 0);
        return last - ((weekdayOf(last) - day.weekday + 7) % 7);
      }
      const first = days(year, day.month, 1);
      return first + ((day.weekday - weekdayOf(first) + 7) % 7) + (day.week - 1) * 7;
    }
  }
}

/** A rule's instant in `year` (Unix seconds), read in local time at `offset`. */
function ruleInstant(rule: DayTime, year: number, offset: number): number {
  const date = ruleDate(rule.day, year);
  // jiff saturates a missing day 365 to the last instant of the year.
  return date === null ? days(year + 1, 1, 1) * 86_400 - 1e-9 : date * 86_400 + rule.time - offset;
}

/** Julian rules whose DST covers at least a whole year, including negative DST (RFC 9636 §3.3.1). */
function allYear(posix: Posix): boolean {
  const dst = posix.dst;
  if (dst === null) {
    return false;
  }
  for (const leap of [false, true]) {
    const seconds = (rule: DayTime, offset: number): number | null => {
      if (rule.day.kind === "weekday_of_month") {
        return null;
      }
      const { kind, day } = rule.day;
      const zeroBased = kind === "julian_zero" ? day : day - 1 + (leap && day >= 60 ? 1 : 0);
      return zeroBased * 86_400 + rule.time - offset;
    };
    const start = seconds(dst.start, posix.stdOffset);
    const end = seconds(dst.end, dst.offset);
    if (start === null || end === null || end - start < (leap ? 366 : 365) * 86_400) {
      return false;
    }
  }
  return true;
}

function utc(seconds: number): Date {
  return new Date(Math.floor(seconds) * 1000);
}

/** jiff's `posix::TimeZone::to_offset`. */
function posixOffset(posix: Posix, seconds: number): number {
  const dst = posix.dst;
  if (dst === null) {
    return posix.stdOffset;
  }
  if (allYear(posix)) {
    return dst.offset;
  }
  const year = utc(seconds).getUTCFullYear();
  const info = (y: number): { start: number; end: number } => ({
    start: ruleInstant(dst.start, y, posix.stdOffset),
    end: ruleInstant(dst.end, y, dst.offset),
  });
  const inDst = (i: { start: number; end: number }): boolean =>
    i.start <= i.end ? i.start <= seconds && seconds < i.end : !(i.end <= seconds && seconds < i.start);
  const current = info(year);
  const startMonth = utc(current.start).getUTCMonth() + 1;
  const endMonth = utc(current.end).getUTCMonth() + 1;
  let summer: boolean;
  if (![1, 12].includes(startMonth) && ![1, 12].includes(endMonth)) {
    if (Math.abs(startMonth - endMonth) > 1 || seconds >= Math.min(current.start, current.end)) {
      summer = inDst(current);
    } else {
      // Before the year's first transition, the previous year's last one decides.
      const previous = info(year - 1);
      summer = previous.end < previous.start;
    }
  } else {
    // Selects the latest transition at or before `seconds` from nearby rule years.
    // At a tie, the later rule year wins. Within one year, an end wins over a start.
    let best: { at: number; summer: boolean } | null = null;
    for (let y = year - 2; y <= year + 2; y += 1) {
      const i = info(y);
      for (const event of [
        { at: i.start, summer: true },
        { at: i.end, summer: false },
      ]) {
        if (event.at <= seconds && (best === null || event.at >= best.at)) {
          best = event;
        }
      }
    }
    summer = best === null ? inDst(current) : best.summer;
  }
  return summer ? dst.offset : posix.stdOffset;
}
