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
});
