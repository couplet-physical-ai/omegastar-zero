import { describe, expect, test } from "bun:test";

import {
  chronoNaive,
  chronoTimestamp,
  logTimestamp,
  nowTimestamp,
  timestampFromMicros,
  timestampFromNanos,
  nowTimestampDb,
  timestampMicros,
  timestampNanos,
  toDbPrecision,
} from "./time.ts";

describe("time", () => {
  test("timestamptz text becomes chrono's serde text", () => {
    const cases: [string, string][] = [
      ["2026-12-19 10:00:00+00", "2026-12-19T10:00:00Z"],
      ["2026-12-19 10:00:00.5+00", "2026-12-19T10:00:00.500Z"],
      ["2026-12-19 10:00:00.12+00", "2026-12-19T10:00:00.120Z"],
      ["2026-12-19 10:00:00.123+00", "2026-12-19T10:00:00.123Z"],
      ["2026-12-19 10:00:00.1234+00", "2026-12-19T10:00:00.123400Z"],
      ["2026-12-19 10:00:00.123456+00", "2026-12-19T10:00:00.123456Z"],
      ["2026-12-19 10:00:00.000001+00", "2026-12-19T10:00:00.000001Z"],
      ["2026-12-19 05:30:00.25+05:30", "2026-12-19T00:00:00.250Z"],
      ["2026-12-31 22:00:00-03", "2027-01-01T01:00:00Z"],
      ["0099-01-01 00:00:00+00", "0099-01-01T00:00:00Z"],
    ];
    for (const [pg, chrono] of cases) expect(chronoTimestamp(pg)).toBe(chrono);
  });

  test("naive timestamps have no zone", () => {
    expect(chronoNaive("2026-12-19 10:00:00.123456")).toBe("2026-12-19T10:00:00.123456");
  });

  test("micros round trip", () => {
    const text = "2026-12-19T10:00:00.123456Z";
    expect(timestampFromMicros(timestampMicros(text))).toBe(text);
    expect(timestampMicros("2026-12-19 10:00:00.123456+00")).toBe(timestampMicros(text));
    expect(nowTimestamp()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3}|\.\d{6}|\.\d{9})?Z$/);
    expect(logTimestamp()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    const wall = Date.now();
    const now = BigInt(timestampMicros(nowTimestamp())) / 1000n;
    expect(Number(now) - wall).toBeLessThan(50);
  });

  test("nanoseconds keep chrono's digit trimming", () => {
    expect(timestampFromNanos(1_797_667_200_000_000_000n)).toBe("2026-12-19T08:00:00Z");
    expect(timestampFromNanos(1_797_667_200_120_000_000n)).toBe("2026-12-19T08:00:00.120Z");
    expect(timestampFromNanos(1_797_667_200_123_400_000n)).toBe("2026-12-19T08:00:00.123400Z");
    expect(timestampFromNanos(1_797_667_200_123_456_789n)).toBe("2026-12-19T08:00:00.123456789Z");
    const second = 1_781_863_402n * 1_000_000_000n;
    expect(timestampFromNanos(second)).toBe("2026-06-19T10:03:22Z");
    expect(timestampFromNanos(second + 120_000_000n)).toBe("2026-06-19T10:03:22.120Z");
    expect(timestampFromNanos(second + 123_456_000n)).toBe("2026-06-19T10:03:22.123456Z");
    expect(timestampFromNanos(second + 123_456_789n)).toBe("2026-06-19T10:03:22.123456789Z");
    expect(timestampFromNanos(second + 1n)).toBe("2026-06-19T10:03:22.000000001Z");
    expect(timestampFromNanos(-1n)).toBe("1969-12-31T23:59:59.999999999Z");
    expect(timestampFromMicros(-1n)).toBe("1969-12-31T23:59:59.999999Z");
    expect(timestampFromNanos(253_402_300_800_000_000_000n)).toBe("+10000-01-01T00:00:00Z");
    expect(timestampFromNanos(-62_198_755_200_000_000_000n)).toBe("-0001-01-01T00:00:00Z");
  });

  test("PostgreSQL's BC years, years past 9999 and offsets with seconds", () => {
    expect(chronoTimestamp("0044-03-15 12:00:00+00 BC")).toBe("-0043-03-15T12:00:00Z");
    expect(chronoTimestamp("10000-01-01 00:00:00+00")).toBe("+10000-01-01T00:00:00Z");
    expect(chronoTimestamp("1880-01-01 00:00:00-04:56:02")).toBe("1880-01-01T04:56:02Z");
    expect(chronoTimestamp("2026-12-19 10:00:00+0530")).toBe("2026-12-19T04:30:00Z");
    expect(chronoNaive("0001-01-01 00:00:00 BC")).toBe("0000-01-01T00:00:00");
    expect(timestampMicros("1969-12-31 23:59:59.999999")).toBe(-1n);
  });

  test("db precision keeps whole microseconds, truncated as sqlx sent them", () => {
    expect(toDbPrecision("2026-12-19T08:00:00.123456789Z")).toBe("2026-12-19T08:00:00.123456Z");
    expect(toDbPrecision("2026-12-19T08:00:00.120000001Z")).toBe("2026-12-19T08:00:00.120Z");
    // sqlx truncates toward 2000-01-01 and folds a leap second into the next one.
    expect(toDbPrecision("1960-01-01T00:00:00.000000100Z")).toBe("1960-01-01T00:00:00.000001Z");
    expect(toDbPrecision("1999-12-31T23:59:59.999999999Z")).toBe("2000-01-01T00:00:00Z");
    expect(toDbPrecision("2016-12-31T22:59:60.500Z")).toBe("2016-12-31T23:00:00.500Z");
    expect(toDbPrecision("2016-12-31T23:59:60.5+01:00")).toBe("2016-12-31T23:00:00.500Z");
    expect(toDbPrecision("2026-12-19 08:00:00.123456+00")).toBe("2026-12-19T08:00:00.123456Z");
    expect(nowTimestampDb()).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3}|\.\d{6})?Z$/);
  });

  test("timestamp nanos are chrono's timestamp_nanos, exact, with its leap second rule", () => {
    // What a probe built against chrono 0.4.45 printed for `DateTime<Utc>::from_str(..).timestamp_nanos_opt()`.
    const cases: [string, bigint | undefined][] = [
      ["2016-12-31T23:59:60.5Z", 1483228800500000000n],
      ["2016-12-31T23:59:60Z", 1483228800000000000n],
      ["2016-12-31T23:59:60.999999999Z", 1483228800999999999n],
      ["2017-01-01T00:59:60.5+01:00", 1483228800500000000n],
      ["1677-09-21T00:12:43.145224192Z", -9223372036854775808n],
      ["1677-09-21T00:12:43.145224191Z", undefined],
      ["2262-04-11T23:47:16.854775807Z", 9223372036854775807n],
      ["2262-04-11T23:47:16.854775808Z", undefined],
      ["1969-12-31T23:59:59.999999999Z", -1n],
      ["1970-01-01T00:00:00Z", 0n],
      ["2026-12-19T10:00:00.123456789+05:30", 1797654600123456789n],
      ["2026-12-19 10:00:00.5 UTC", 1797674400500000000n],
    ];
    for (const [text, nanos] of cases) {
      if (nanos === undefined) expect(() => timestampNanos(text)).toThrow(RangeError);
      else expect([text, timestampNanos(text)]).toEqual([text, nanos]);
    }
    // PostgreSQL's text too.
    expect(timestampNanos("2026-12-19 10:00:00.123456+00")).toBe(timestampMicros("2026-12-19T10:00:00.123456Z") * 1000n);
  });
});
