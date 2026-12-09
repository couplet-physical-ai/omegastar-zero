import { describe, expect, it } from "vitest";

import { applyCompletion, findTrigger, matchUsers, mentionMarkup, uploadMarkdown, wrapSelection } from "./autocomplete";
import { clampCrop, coverScale, sourceRect } from "./crop";
import { QUICK, emojiChar, parseCatalog, searchEmoji } from "./emoji";
import { parseNarrowHash } from "./narrow";
import { pathToRoute, routeToPath } from "./route";
import { buildRows, landingIndex } from "./rows";
import { indexAt, layout, visibleRange } from "./virtual";
import type { Message, User } from "./zulip";

const user = (user_id: number, full_name: string, over: Partial<User> = {}): User => ({
  user_id,
  full_name,
  email: `user${user_id}@x.test`,
  is_bot: false,
  ...over,
});

const msg = (id: number, over: Partial<Message> = {}): Message => ({
  id,
  sender_id: 11,
  sender_full_name: "Lin",
  content: "",
  timestamp: 1000 + id * 60,
  type: "stream",
  stream_id: 4,
  subject: "perf",
  display_recipient: "engineering",
  reactions: [],
  flags: [],
  ...over,
});

describe("autocomplete triggers", () => {
  it("finds mentions and emoji before the caret", () => {
    expect(findTrigger("hi @li", 6)).toEqual({ kind: "mention", query: "li", start: 3 });
    expect(findTrigger("@", 1)).toEqual({ kind: "mention", query: "", start: 0 });
    expect(findTrigger("(:tad", 5)).toEqual({ kind: "emoji", query: "tad", start: 1 });
    expect(findTrigger("x :t", 4)).toBeNull();
    expect(findTrigger("mail@host", 9)).toBeNull();
    expect(findTrigger("10:30", 5)).toBeNull();
    expect(findTrigger("hi @li there", 12)).toBeNull();
  });

  it("replaces the trigger and moves the caret", () => {
    const text = "hey @li how";
    const trigger = findTrigger(text, 7);
    expect(trigger).not.toBeNull();
    if (!trigger) return;
    expect(applyCompletion(text, 7, trigger, "@**Lin Park** ")).toEqual({ text: "hey @**Lin Park**  how", caret: 18 });
  });

  it("adds the id to mentions of shared names", () => {
    const a = user(9, "Grace Hopper");
    const b = user(10, "Grace Hopper");
    const c = user(11, "Lin Park");
    expect(mentionMarkup(a, [a, b, c])).toBe("@**Grace Hopper|9** ");
    expect(mentionMarkup(c, [a, b, c])).toBe("@**Lin Park** ");
  });

  it("ranks people by name prefix, then word prefix, then email, skipping bots and inactive", () => {
    const people = [
      user(1, "Sam Linden"),
      user(2, "Lin Park"),
      user(3, "Ann Other", { email: "lin.a@x.test" }),
      user(4, "Lina Bot", { is_bot: true }),
      user(5, "Lindsay Gone", { is_active: false }),
      user(6, "Lin Me"),
      user(7, "Zed", { delivery_email: "linz@x.test" }),
    ];
    expect(matchUsers(people, "lin", 6).map((u) => u.user_id)).toEqual([2, 6, 1, 3, 7]);
    expect(matchUsers(people, "LIN", 6, 2).map((u) => u.user_id)).toEqual([2, 6]);
    expect(matchUsers(people, "qq", 6)).toEqual([]);
  });

  it("wraps selections and placeholders", () => {
    expect(wrapSelection("make bold", 5, 9, "**")).toEqual({ text: "make **bold**", start: 7, end: 11 });
    expect(wrapSelection("x", 1, 1, "[", "](https://)", "link")).toEqual({ text: "x[link](https://)", start: 2, end: 6 });
    expect(wrapSelection("", 0, 0, "`")).toEqual({ text: "`text`", start: 1, end: 5 });
  });

  it("links uploads without breaking the markdown", () => {
    expect(uploadMarkdown("a[1].png", "/user_uploads/1/a.png")).toBe("[a1.png](/user_uploads/1/a.png)");
  });
});

describe("crop", () => {
  it("covers the viewport with the short side", () => {
    expect(coverScale(400, 200, 100)).toBe(0.5);
  });

  it("clamps zoom and pan", () => {
    expect(clampCrop(400, 200, 100, { zoom: 9, dx: 0, dy: 0 }).zoom).toBe(4);
    expect(clampCrop(400, 200, 100, { zoom: 0.5, dx: 0, dy: 0 }).zoom).toBe(1);
    expect(clampCrop(400, 200, 100, { zoom: 1, dx: 500, dy: 50 })).toEqual({ zoom: 1, dx: 50, dy: 0 });
    expect(clampCrop(400, 200, 100, { zoom: 1, dx: -500, dy: -50 })).toEqual({ zoom: 1, dx: -50, dy: 0 });
  });

  it("maps the viewport back to a source square", () => {
    expect(sourceRect(400, 200, 100, { zoom: 1, dx: 0, dy: 0 })).toEqual({ x: 100, y: 0, size: 200 });
    expect(sourceRect(400, 200, 100, { zoom: 1, dx: 50, dy: 0 })).toEqual({ x: 0, y: 0, size: 200 });
    expect(sourceRect(400, 200, 100, { zoom: 2, dx: -50, dy: 25 })).toEqual({ x: 200, y: 25, size: 100 });
  });
});

describe("emoji", () => {
  const catalog = parseCatalog([
    ["Smileys", [["1f604", "smile", "happy"], ["1f60e", "sunglasses"]]],
    ["Activities", [["1f389", "tada", "party_popper"]]],
  ]);

  it("indexes names and aliases", () => {
    expect(catalog.byName.get("happy")?.code).toBe("1f604");
    expect(catalog.byName.get("party_popper")?.name).toBe("tada");
    expect(catalog.categories.map((c) => c.emoji.length)).toEqual([2, 1]);
  });

  it("searches prefix matches before substring matches, quick set first, without duplicates", () => {
    const all = catalog.categories.flatMap((c) => c.emoji);
    expect(searchEmoji(all, ":ta").map((e) => e.name)).toEqual(["tada"]);
    expect(searchEmoji(all, "popper").map((e) => e.name)).toEqual(["tada"]);
    expect(searchEmoji(all, "sun")[0]?.name).toBe("sunglasses");
    expect(searchEmoji(all, "s", 3)).toHaveLength(3);
    expect(searchEmoji([], "zzz")).toEqual([]);
  });

  it("builds characters from code points", () => {
    expect(emojiChar("1f44d")).toBe("👍");
    expect(emojiChar("zz")).toBe("");
    expect(QUICK.every((e) => emojiChar(e.code).length > 0)).toBe(true);
  });
});

describe("narrow links", () => {
  it("parses channel, topic and dm links", () => {
    expect(parseNarrowHash("#narrow/channel/5-design/topic/icons/with/349")).toEqual({
      view: { kind: "channel", streamId: 5 },
      topic: "icons",
    });
    expect(parseNarrowHash("/#narrow/stream/5-design/topic/release.200.2E3")).toEqual({
      view: { kind: "channel", streamId: 5 },
      topic: "release 0.3",
    });
    expect(parseNarrowHash("#narrow/channel/7-x")).toEqual({ view: { kind: "channel", streamId: 7 } });
    expect(parseNarrowHash("#narrow/dm/12,8-group")).toEqual({ view: { kind: "dm", userIds: [8, 12] } });
    expect(parseNarrowHash("#narrow/channel/x")).toBeNull();
    expect(parseNarrowHash("#narrow/dm/abc")).toBeNull();
    expect(parseNarrowHash("#narrow/search/x")).toBeNull();
  });
});

describe("routes", () => {
  it("round-trips views and threads", () => {
    const cases = [
      { view: { kind: "channel" as const, streamId: 4 }, thread: null },
      { view: { kind: "channel" as const, streamId: 4 }, thread: { streamId: 4, topic: "release 0.3/rc" } },
      { view: { kind: "dm" as const, userIds: [12, 13] }, thread: null },
      { view: { kind: "search" as const, query: "from:lin deploy" }, thread: null },
    ];
    for (const route of cases) expect(pathToRoute(routeToPath(route))).toEqual(route);
  });

  it("writes canonical paths", () => {
    expect(routeToPath({ view: { kind: "dm", userIds: [13, 12] }, thread: null })).toBe("/chat/dm/12,13");
    expect(routeToPath({ view: { kind: "topic", streamId: 4, topic: "x" }, thread: null })).toBe("/chat/channel/4");
    expect(routeToPath({ view: null, thread: null })).toBe("/chat");
    expect(routeToPath({ view: { kind: "dm", userIds: [1] }, thread: { streamId: 4, topic: "x" } })).toBe("/chat/dm/1");
  });

  it("ignores unknown paths", () => {
    for (const path of ["/chat", "/chat/", "/chat/channel/abc", "/chat/dm/", "/chat/search", "/chat/other/1"]) {
      expect(pathToRoute(path)).toEqual({ view: null, thread: null });
    }
    expect(pathToRoute("/chat/channel/4/topic/%E0%A4%A")).toEqual({
      view: { kind: "channel", streamId: 4 },
      thread: { streamId: 4, topic: "%E0%A4%A" },
    });
  });
});

const dayOf = (s: number) => String(Math.floor(s / 86400));

describe("rows", () => {
  it("adds day dividers, topic headers, the unread divider and groups by sender", () => {
    const rows = buildRows(
      [msg(1), msg(2), msg(3, { sender_id: 12 }), msg(4, { subject: "other", sender_id: 12 }), msg(5, { sender_id: 12, subject: "other", timestamp: 1000 + 5 * 60 + 400 })],
      { topics: true, firstUnread: 3, dayOf },
    );
    expect(rows.map((r) => (r.kind === "message" ? `m${r.id}${r.grouped ? "g" : ""}` : r.kind))).toEqual([
      "day",
      "topic",
      "m1",
      "m2g",
      "unread",
      "m3",
      "topic",
      "m4",
      "m5",
    ]);
    expect(landingIndex(rows)).toBe(4);
  });

  it("skips topic headers in dm and thread views and breaks groups at a new day", () => {
    const rows = buildRows([msg(1), msg(2, { timestamp: 90000 })], { topics: false, dayOf });
    expect(rows.map((r) => r.kind)).toEqual(["day", "message", "day", "message"]);
    expect(rows.filter((r) => r.kind === "message").every((r) => r.kind === "message" && !r.grouped)).toBe(true);
    expect(landingIndex(rows)).toBe(3);
    expect(landingIndex([])).toBe(-1);
  });

  it("does not group across different topics when topic headers are hidden", () => {
    const rows = buildRows([msg(1), msg(2, { subject: "x" })], { topics: false, dayOf });
    expect(rows.at(-1)).toEqual({ kind: "message", key: "m:2", id: 2, grouped: false });
  });
});

describe("virtual layout", () => {
  const keys = ["a", "b", "c", "d"];
  const measured = new Map([
    ["b", 100],
    ["d", 10],
  ]);
  const { starts, total } = layout(keys, measured, () => 50);

  it("uses measured heights and estimates the rest", () => {
    expect(starts).toEqual([0, 50, 150, 200]);
    expect(total).toBe(210);
  });

  it("finds the row at an offset", () => {
    expect(indexAt(starts, total, 0)).toBe(0);
    expect(indexAt(starts, total, 49)).toBe(0);
    expect(indexAt(starts, total, 50)).toBe(1);
    expect(indexAt(starts, total, 149)).toBe(1);
    expect(indexAt(starts, total, 205)).toBe(3);
    expect(indexAt(starts, total, 999)).toBe(3);
    expect(indexAt([], 0, 10)).toBe(0);
  });

  it("returns the padded visible range", () => {
    expect(visibleRange(starts, total, 60, 50, 0)).toEqual([1, 1]);
    expect(visibleRange(starts, total, 60, 100, 0)).toEqual([1, 2]);
    expect(visibleRange(starts, total, 60, 50, 20)).toEqual([0, 1]);
    expect(visibleRange(starts, total, 60, 50, 95)).toEqual([0, 3]);
    expect(visibleRange([], 0, 0, 100, 10)).toEqual([0, -1]);
  });
});
