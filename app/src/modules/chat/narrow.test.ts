import { describe, expect, it } from "vitest";

import { SEARCH_PAGE, buildNarrow, dmPeers, messageInView, parseSearch, resultCount, viewKey, viewOfMessage } from "./narrow";
import type { Message } from "./zulip";

const lookup = {
  channelId: (name: string) => ({ engineering: 4, "design team": 5 })[name.toLowerCase()],
  userId: (name: string) => ({ lin: 11, "lin park": 11 })[name.toLowerCase()],
};

function msg(over: Partial<Message>): Message {
  return {
    id: 1,
    sender_id: 11,
    sender_full_name: "Lin",
    content: "",
    timestamp: 0,
    type: "stream",
    stream_id: 4,
    subject: "Release",
    display_recipient: "engineering",
    reactions: [],
    flags: [],
    ...over,
  };
}

const dm = (ids: number[]) =>
  msg({ type: "private", stream_id: undefined, subject: "", display_recipient: ids.map((id) => ({ id, full_name: "", email: "" })) });

describe("buildNarrow", () => {
  it("builds channel, topic and dm narrows", () => {
    expect(buildNarrow({ kind: "channel", streamId: 4 })).toEqual([{ operator: "channel", operand: 4 }]);
    expect(buildNarrow({ kind: "topic", streamId: 4, topic: "perf" })).toEqual([
      { operator: "channel", operand: 4 },
      { operator: "topic", operand: "perf" },
    ]);
    expect(buildNarrow({ kind: "dm", userIds: [13, 12] })).toEqual([{ operator: "dm", operand: [12, 13] }]);
  });

  it("parses search queries", () => {
    expect(buildNarrow({ kind: "search", query: "in:engineering from:lin has:image deploy failed" }, lookup)).toEqual([
      { operator: "channel", operand: 4 },
      { operator: "sender", operand: 11 },
      { operator: "has", operand: "image" },
      { operator: "search", operand: "deploy failed" },
    ]);
  });

  it("searches as plain text without a lookup", () => {
    expect(buildNarrow({ kind: "search", query: "in:engineering x" })).toEqual([{ operator: "search", operand: "in:engineering x" }]);
  });
});

describe("parseSearch", () => {
  it("supports #channel, quoted names, topic and is:", () => {
    expect(parseSearch('#engineering topic:"db migrations" is:unread from:"Lin Park"', lookup)).toEqual([
      { operator: "channel", operand: 4 },
      { operator: "topic", operand: "db migrations" },
      { operator: "is", operand: "unread" },
      { operator: "sender", operand: 11 },
    ]);
    expect(parseSearch('in:"design team"', lookup)).toEqual([{ operator: "channel", operand: 5 }]);
    expect(parseSearch("channel:#engineering stream:engineering", lookup)).toEqual([
      { operator: "channel", operand: 4 },
      { operator: "channel", operand: 4 },
    ]);
  });

  it("keeps unknown operators, channels and users as text", () => {
    expect(parseSearch("#nowhere from:nobody has:pets is:weird url:x", lookup)).toEqual([
      { operator: "search", operand: "#nowhere from:nobody has:pets is:weird url:x" },
    ]);
    expect(parseSearch("#", lookup)).toEqual([{ operator: "search", operand: "#" }]);
  });

  it("lower-cases has and is operands", () => {
    expect(parseSearch("HAS:Link IS:Starred", lookup)).toEqual([
      { operator: "has", operand: "link" },
      { operator: "is", operand: "starred" },
    ]);
  });

  it("returns nothing for a blank query", () => {
    expect(parseSearch("   ", lookup)).toEqual([]);
  });
});

describe("views", () => {
  it("keys views stably", () => {
    expect(viewKey({ kind: "dm", userIds: [13, 12] })).toBe("d:12,13");
    expect(viewKey({ kind: "topic", streamId: 4, topic: "Perf" })).toBe("t:4:perf");
    expect(viewKey({ kind: "channel", streamId: 4 })).toBe("c:4");
    expect(viewKey({ kind: "search", query: "x" })).toBe("s:x");
  });

  it("finds dm peers without the caller", () => {
    expect(dmPeers(dm([8, 13, 12]), 8)).toEqual([12, 13]);
    expect(dmPeers(dm([8]), 8)).toEqual([8]);
    expect(dmPeers(msg({}), 8)).toEqual([]);
  });

  it("matches live messages to views", () => {
    const m = msg({});
    expect(messageInView({ kind: "channel", streamId: 4 }, m, 8)).toBe(true);
    expect(messageInView({ kind: "channel", streamId: 5 }, m, 8)).toBe(false);
    expect(messageInView({ kind: "topic", streamId: 4, topic: "release" }, m, 8)).toBe(true);
    expect(messageInView({ kind: "topic", streamId: 4, topic: "other" }, m, 8)).toBe(false);
    expect(messageInView({ kind: "topic", streamId: 5, topic: "release" }, m, 8)).toBe(false);
    expect(messageInView({ kind: "dm", userIds: [11] }, m, 8)).toBe(false);
    expect(messageInView({ kind: "dm", userIds: [13, 12] }, dm([8, 12, 13]), 8)).toBe(true);
    expect(messageInView({ kind: "dm", userIds: [12] }, dm([8, 12, 13]), 8)).toBe(false);
    expect(messageInView({ kind: "channel", streamId: 4 }, dm([8, 12]), 8)).toBe(false);
    expect(messageInView({ kind: "search", query: "x" }, m, 8)).toBe(false);
  });

  it("finds the view of a message", () => {
    expect(viewOfMessage(msg({}), 8)).toEqual({ kind: "channel", streamId: 4 });
    expect(viewOfMessage(dm([8, 12]), 8)).toEqual({ kind: "dm", userIds: [12] });
  });
});

describe("resultCount", () => {
  it("says result for one and results for any other count", () => {
    expect(resultCount(0)).toBe("0 results");
    expect(resultCount(1)).toBe("1 result");
    expect(resultCount(2)).toBe("2 results");
    expect(resultCount(SEARCH_PAGE - 1)).toBe("99 results");
  });

  it("adds a plus when a full page came back", () => {
    expect(resultCount(SEARCH_PAGE)).toBe("100+ results");
    expect(resultCount(SEARCH_PAGE + 1)).toBe("100+ results");
  });
});
