// Checks jiff's time zone rules.

import { describe, expect, test } from "bun:test";

import { OmzError } from "../../core/index.ts";
import type { QuietHours } from "./model.ts";
import { active, check } from "./quiet.ts";

function window(start: string, end: string, tz: string): QuietHours {
  return { start, end, tz };
}

function at(text: string): Date {
  return new Date(text);
}

/** The field names of the `invalid_quiet_hours` error `check` throws, in order. */
function wrongFields(quiet: QuietHours): string[] {
  try {
    check(quiet);
  } catch (error) {
    expect(error).toBeInstanceOf(OmzError);
    const body = (error as OmzError).body();
    expect(body.error.code).toBe("invalid_quiet_hours");
    return Object.keys(body.error.fields ?? {});
  }
  return [];
}

describe("quiet", () => {
  test("overnight_windows_are_read_in_their_own_zone", () => {
    const night = window("22:00", "07:00", "America/New_York");
    const cases: [string, boolean][] = [
      ["2026-12-10T03:30:00Z", true],
      ["2026-12-10T02:59:00Z", false],
      ["2026-12-10T03:00:00Z", true],
      ["2026-12-10T11:59:00Z", true],
      ["2026-12-10T12:00:00Z", false],
      ["2026-12-10T17:00:00Z", false],
    ];
    for (const [now, quiet] of cases) {
      expect([now, active(night, at(now))]).toStrictEqual([now, quiet]);
    }
  });

  test("daytime_windows_include_the_start_and_exclude_the_end", () => {
    const lunch = window("12:00", "13:00", "UTC");
    const cases: [string, boolean][] = [
      ["2026-12-10T11:59:00Z", false],
      ["2026-12-10T12:00:00Z", true],
      ["2026-12-10T12:59:00Z", true],
      ["2026-12-10T13:00:00Z", false],
    ];
    for (const [now, quiet] of cases) {
      expect([now, active(lunch, at(now))]).toStrictEqual([now, quiet]);
    }
    expect(active(window("09:00", "09:00", "UTC"), at("2026-12-10T09:00:00Z"))).toBe(false);
  });

  test("malformed_windows_are_refused_and_never_silence", () => {
    const bad: [QuietHours, string][] = [
      [window("22", "07:00", "UTC"), "quiet_hours.start"],
      [window("22:00", "7:00", "UTC"), "quiet_hours.end"],
      [window("25:00", "07:00", "UTC"), "quiet_hours.start"],
      [window("22:00", "07:60", "UTC"), "quiet_hours.end"],
      [window("22:00", "07:00", "Mars/Olympus"), "quiet_hours.tz"],
    ];
    for (const [quiet, field] of bad) {
      expect(wrongFields(quiet)).toStrictEqual([field]);
      expect(active(quiet, at("2026-12-10T23:00:00Z"))).toBe(false);
    }
    expect(() => check(window("22:00", "07:00", "Europe/Berlin"))).not.toThrow();
  });

  // Beyond the Rust inline tests: what `TimeZone::get` and `Time::new` accept, and offsets across DST.

  test("every_wrong_field_is_named_in_key_order", () => {
    expect(wrongFields(window("x", "y", "Nowhere/City"))).toStrictEqual([
      "quiet_hours.end",
      "quiet_hours.start",
      "quiet_hours.tz",
    ]);
    const error = (() => {
      try {
        check(window("22:00", "07:00", "Nowhere/City"));
      } catch (thrown) {
        return thrown as OmzError;
      }
      throw new Error("no error");
    })();
    expect(error.status()).toBe(400);
    expect(error.body().error.message).toBe("quiet hours need start and end as HH:MM and an IANA time zone");
    expect(error.body().error.fields).toStrictEqual({ "quiet_hours.tz": "Use a time zone such as Europe/Berlin" });
  });

  test("zones_are_found_as_jiff_finds_them", () => {
    for (const tz of ["UTC", "utc", "Etc/Unknown", "europe/BERLIN", "America/New_York", "Etc/GMT+5"]) {
      expect([tz, wrongFields(window("22:00", "07:00", tz))]).toStrictEqual([tz, []]);
    }
    for (const tz of ["", "+01:00", "UTC+1", "Europe", "zone.tab", "Europe/Berlin/", " Europe/Berlin"]) {
      expect([tz, wrongFields(window("22:00", "07:00", tz))]).toStrictEqual([tz, ["quiet_hours.tz"]]);
    }
  });

  test("clock_times_are_read_as_jiff_reads_them", () => {
    for (const time of ["00:00", "23:59", "+9:30", "-0:00", "09:+5"]) {
      expect([time, wrongFields(window(time, "07:00", "UTC"))]).toStrictEqual([time, []]);
    }
    for (const time of ["24:00", "9:30", "09:5", "09:300", "-1:00", "aa:bb", "09-30", "09:30:00", "٠٩:٣٠"]) {
      expect([time, wrongFields(window(time, "07:00", "UTC"))]).toStrictEqual([time, ["quiet_hours.start"]]);
    }
    // `+9:30` is 09:30.
    expect(active(window("+9:30", "10:00", "UTC"), at("2026-12-10T09:45:00Z"))).toBe(true);
  });

  test("offsets_follow_the_zone_across_daylight_saving", () => {
    // 01:00 to 02:00 local in Berlin: UTC+1 in winter, UTC+2 in summer.
    const berlin = window("01:00", "02:00", "Europe/Berlin");
    expect(active(berlin, at("2026-01-15T00:30:00Z"))).toBe(true);
    expect(active(berlin, at("2026-07-15T23:30:00Z"))).toBe(true);
    expect(active(berlin, at("2026-07-15T00:30:00Z"))).toBe(false);
    // Sydney is UTC+11 in January and UTC+10 in July; far-future dates come from the TZ rule.
    const sydney = window("12:00", "13:00", "Australia/Sydney");
    expect(active(sydney, at("2026-01-15T01:30:00Z"))).toBe(true);
    expect(active(sydney, at("2026-07-15T02:30:00Z"))).toBe(true);
    expect(active(sydney, at("2090-01-15T01:30:00Z"))).toBe(true);
    expect(active(sydney, at("2090-07-15T02:30:00Z"))).toBe(true);
    // Kolkata has no DST and a half-hour offset.
    expect(active(window("05:30", "05:31", "Asia/Kolkata"), at("2026-03-01T00:00:30Z"))).toBe(true);
  });

  test("offsets_agree_with_the_platform_time_zone_data", () => {
    const zones = [
      "Europe/Berlin",
      "Europe/London",
      "America/New_York",
      "America/Los_Angeles",
      "Australia/Sydney",
      "Australia/Lord_Howe",
      "Pacific/Auckland",
      "Pacific/Chatham",
      "Asia/Kolkata",
      "Asia/Kathmandu",
      "Asia/Tokyo",
      "America/St_Johns",
      "Africa/Johannesburg",
    ];
    for (const tz of zones) {
      const format = new Intl.DateTimeFormat("en-GB", {
        timeZone: tz,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      // Every 7 days and 13 hours across 2024 to 2030, and around each instant.
      for (let t = Date.UTC(2024, 0, 1); t < Date.UTC(2031, 0, 1); t += (7 * 24 + 13) * 3_600_000) {
        const [hour, minute] = format.format(t).split(":") as [string, string];
        const start = `${hour}:${minute}`;
        const next = (Number(hour) * 60 + Number(minute) + 1) % 1440;
        const end = `${String(Math.floor(next / 60)).padStart(2, "0")}:${String(next % 60).padStart(2, "0")}`;
        // The minute containing `t` in the zone is quiet; the minute after it is not.
        expect([tz, new Date(t).toISOString(), active(window(start, end, tz), t)]).toStrictEqual([
          tz,
          new Date(t).toISOString(),
          true,
        ]);
        expect([tz, new Date(t).toISOString(), active(window(end, start, tz), t)]).toStrictEqual([
          tz,
          new Date(t).toISOString(),
          false,
        ]);
      }
    }
  });
});
