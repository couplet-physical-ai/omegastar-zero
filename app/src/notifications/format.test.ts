import { describe, expect, it } from "vitest";

import { countLabel } from "./Bell";
import { dayGroup, groupByDay, kindIcon, shownBody, shownSubtitle, timeAgo } from "./format";
import { isClock, KINDS, testLines } from "./NotificationSettings";

const at = (year: number, month: number, day: number, hour: number, minute: number, second = 0) =>
  new Date(year, month, day, hour, minute, second).toISOString();

describe("timeAgo", () => {
  const now = new Date(2026, 11, 10, 15, 0, 0);

  it.each([
    [at(2026, 11, 10, 14, 59, 30), "just now"],
    [at(2026, 11, 10, 14, 59), "1 min ago"],
    [at(2026, 11, 10, 14, 54), "6 min ago"],
    [at(2026, 11, 10, 12, 0), "3 h ago"],
    [at(2026, 11, 10, 0, 30), "14 h ago"],
    [at(2026, 11, 9, 9, 5), "yesterday"],
  ])("%s is %s", (value, label) => {
    expect(timeAgo(value, now)).toBe(label);
  });

  it("falls back to the shared date, with the year only when it differs", () => {
    expect(timeAgo(at(2026, 11, 1, 9, 0), now)).toContain("1");
    expect(timeAgo(at(2025, 5, 1, 9, 0), now)).toContain("2025");
    expect(timeAgo(at(2026, 11, 1, 9, 0), now)).not.toContain("2026");
    expect(timeAgo("not a date", now)).toBe("");
  });
});

describe("labels", () => {
  it("picks the module icon of a kind", () => {
    expect(kindIcon("chat.mention")).toBe("chat");
    expect(kindIcon("connections.request")).toBe("link");
    expect(kindIcon("docs.comment")).toBe("doc");
    expect(kindIcon("passwords.shared")).toBe("lock");
    expect(kindIcon("access.role")).toBe("shield");
    expect(kindIcon("test")).toBe("bell");
  });

  it("caps the bell count", () => {
    expect(countLabel(7)).toBe("7");
    expect(countLabel(99)).toBe("99");
    expect(countLabel(100)).toBe("99+");
  });

  it("lists every preference the server knows", () => {
    expect(KINDS.map((kind) => kind.key)).toEqual(["chat_direct", "chat_mention", "chat_followed", "connections", "docs", "passwords", "access", "modules", "server"]);
  });

  it.each([
    ["22:00", true],
    ["07:05", true],
    ["23:59", true],
    ["24:00", false],
    ["7:00", false],
    ["12:60", false],
    ["", false],
  ])("%s is a clock time: %s", (value, ok) => {
    expect(isClock(value)).toBe(ok);
  });

  it("explains each device's test result", () => {
    const lines = testLines({
      inbox_id: "n1",
      devices: [
        { device_id: "d1", name: "Ada's iPhone", result: "sent", status: 200 },
        { device_id: "d2", name: null, result: "failed", status: 403, reason: "InvalidProviderToken" },
        { device_id: "d3", result: "failed" },
        { device_id: "d4", result: "removed", status: 410, reason: "Unregistered" },
        { device_id: "d5", result: "not_configured" },
      ],
    });
    expect(lines).toEqual([
      { id: "d1", name: "Ada's iPhone", ok: true, detail: "Sent" },
      { id: "d2", name: "Device 2", ok: false, detail: "Apple answered 403: InvalidProviderToken" },
      { id: "d3", name: "Device 3", ok: false, detail: "Not sent" },
      { id: "d4", name: "Device 4", ok: false, detail: "Apple called the token dead, so the server removed this device" },
      { id: "d5", name: "Device 5", ok: false, detail: "Apple push is not set up on this server" },
    ]);
  });
});

describe("day groups", () => {
  const now = new Date(2026, 11, 10, 15, 0, 0);

  it("splits by the local calendar", () => {
    expect(dayGroup(at(2026, 11, 10, 0, 1), now)).toBe("Today");
    expect(dayGroup(at(2026, 11, 9, 23, 59), now)).toBe("Yesterday");
    expect(dayGroup(at(2026, 11, 9, 0, 0), now)).toBe("Yesterday");
    expect(dayGroup(at(2026, 11, 8, 23, 59), now)).toBe("Earlier");
    expect(dayGroup("not a date", now)).toBe("Earlier");
  });

  it("keeps the order and leaves out empty groups", () => {
    const items = [
      { id: "a", created_at: at(2026, 11, 10, 14, 0) },
      { id: "b", created_at: at(2026, 11, 1, 9, 0) },
      { id: "c", created_at: at(2026, 11, 10, 9, 0) },
    ];
    expect(groupByDay(items, now).map((group) => [group.label, group.items.map((item) => item.id)])).toEqual([
      ["Today", ["a", "c"]],
      ["Earlier", ["b"]],
    ]);
    expect(groupByDay([], now)).toEqual([]);
  });
});

describe("shownSubtitle", () => {
  it("drops a subtitle the body already shows, as a task assignment's title", () => {
    expect(shownSubtitle({ subtitle: "Ship it", body: "Ship it" })).toBeNull();
    expect(shownSubtitle({ subtitle: "Ship it", body: " Ship it\n" })).toBeNull();
  });
  it("keeps a subtitle that adds something", () => {
    expect(shownSubtitle({ subtitle: "Ship it", body: "looks good" })).toBe("Ship it");
    expect(shownSubtitle({ subtitle: "Ship it", body: null })).toBe("Ship it");
  });
  it("shows none for an empty subtitle", () => {
    expect(shownSubtitle({ subtitle: "", body: "x" })).toBeNull();
    expect(shownSubtitle({ subtitle: null, body: "x" })).toBeNull();
  });
});

describe("shownBody", () => {
  it("drops a body the title already names, so a share shows the page once", () => {
    expect(shownBody({ title: "Ada Example shared r2-share page with you", body: "r2-share page" })).toBeNull();
    expect(shownBody({ title: "Ada Example assigned you SEED-4", body: "Fix the pump" })).toBe("Fix the pump");
    expect(shownBody({ title: "Ada", body: "  " })).toBeNull();
  });
});
