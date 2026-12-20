// The pure tests of crates/omz-meet/src/tests.rs that need no database:
// room status from people and schedule, and room names made from titles.

import { describe, expect, test } from "bun:test";

import {
  newId,
  nowNanos,
  nowTimestamp,
  timestampFromMicros,
  timestampFromNanos,
  timestampMicros,
} from "../../core/index.ts";
import { roomStatus, slugFrom, title } from "./handlers.ts";
import { RoomStatus } from "./model.ts";
import type { RoomRow } from "./store.ts";
import { validRoom } from "./token.ts";

const MINUTE = 60_000_000n;

function row(starts: number | null, ends: number | null): RoomRow {
  const now = nowTimestamp();
  const at = timestampMicros(now);
  return {
    id: newId(),
    slug: "weekly",
    title: "Weekly",
    created_by: newId(),
    guests_allowed: true,
    starts_at: starts === null ? null : timestampFromMicros(at + BigInt(starts) * MINUTE),
    ends_at: ends === null ? null : timestampFromMicros(at + BigInt(ends) * MINUTE),
    created_at: now,
    updated_at: now,
  };
}

describe("handlers", () => {
  test("rooms_are_live_while_people_are_in_them_else_follow_their_schedule", () => {
    const now = nowTimestamp();
    expect(roomStatus(row(null, null), now, null)).toBe(RoomStatus.Open);
    expect(roomStatus(row(null, null), now, 0)).toBe(RoomStatus.Open);
    expect(roomStatus(row(30, null), now, null)).toBe(RoomStatus.Scheduled);
    expect(roomStatus(row(-30, -1), now, null)).toBe(RoomStatus.Ended);
    expect(roomStatus(row(-30, 30), now, null)).toBe(RoomStatus.Open);
    expect(roomStatus(row(30, null), now, 2)).toBe(RoomStatus.Live);
    expect(roomStatus(row(null, -1), now, 1)).toBe(RoomStatus.Live);
    const edge = row(0, 0);
    expect(roomStatus(edge, edge.ends_at as string, null)).toBe(RoomStatus.Ended);
    const start = row(0, null);
    expect(roomStatus(start, start.starts_at as string, null)).toBe(RoomStatus.Open);
  });

  test("room_names_come_from_titles_and_stay_valid", () => {
    expect(slugFrom("Weekly Ops sync!", "a1b2c3")).toBe("weekly-ops-sync-a1b2c3");
    expect(slugFrom("  Ünïcode -- Café  ", "a1b2c3")).toBe("n-code-caf-a1b2c3");
    expect(slugFrom("!!!", "a1b2c3")).toBe("a1b2c3");
    const long = slugFrom("word ".repeat(40), "a1b2c3");
    expect(long.length).toBe(64);
    expect(validRoom(long)).toBe(true);
    expect(long.endsWith("-a1b2c3")).toBe(true);
    expect(long.includes("--")).toBe(false);
    expect(title("  Standup ")).toBe("Standup");
    expect(() => title("   ")).toThrow();
    expect(() => title("x".repeat(201))).toThrow();
    expect([...title("é".repeat(200))].length).toBe(200);
  });
});

describe("utc now", () => {
  test("timestamps_keep_nanoseconds_as_chrono_writes_them", () => {
    const second = 1_781_863_402n * 1_000_000_000n;
    expect(timestampFromNanos(second)).toBe("2026-06-19T10:03:22Z");
    expect(timestampFromNanos(second + 120_000_000n)).toBe("2026-06-19T10:03:22.120Z");
    expect(timestampFromNanos(second + 123_456_000n)).toBe("2026-06-19T10:03:22.123456Z");
    expect(timestampFromNanos(second + 123_456_789n)).toBe("2026-06-19T10:03:22.123456789Z");
    expect(timestampFromNanos(second + 1n)).toBe("2026-06-19T10:03:22.000000001Z");
    expect(timestampFromNanos(-1n)).toBe("1969-12-31T23:59:59.999999999Z");
    expect(timestampMicros(timestampFromNanos(second + 123_456_789n))).toBe(1_781_863_402_123_456n);
  });

  test("now_follows_the_wall_clock", () => {
    const before = BigInt(Date.now() - 1) * 1_000_000n;
    const at = nowNanos();
    const after = BigInt(Date.now() + 2) * 1_000_000n;
    expect(at >= before && at < after).toBe(true);
  });
});
