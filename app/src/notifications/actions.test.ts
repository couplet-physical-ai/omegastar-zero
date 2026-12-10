import { describe, expect, it, vi } from "vitest";

import type { PendingAction } from "../mobile/native";
import { type ActionDeps, appPath, isChatTarget, openPath, parsePayload, runAction } from "./actions";

const ORIGIN = "https://work.example.com";

describe("appPath", () => {
  it.each([
    ["/chat/channel/12/topic/Q1%20roadmap", "/chat/channel/12/topic/Q1%20roadmap"],
    ["/chat/stream/12/topic/Q1%20roadmap", "/chat/channel/12/topic/Q1%20roadmap"],
    ["omegastarzero://chat/dm/7,9", "/chat/dm/7,9"],
    ["omegastarzero:///docs/pages/4", "/docs/pages/4"],
    ["omegastarzero://connections?request=5", "/connections?request=5"],
    [`${ORIGIN}/people/42?tab=org`, "/people/42?tab=org"],
  ])("%s opens %s", (url, path) => {
    expect(appPath(url, ORIGIN)).toBe(path);
  });

  it.each([null, undefined, "", "//evil.example.com/x", "https://evil.example.com/chat", "not a url", "javascript:alert(1)"])(
    "%s stays out of the app",
    (url) => {
      expect(appPath(url, ORIGIN)).toBeNull();
    },
  );
});

describe("openPath", () => {
  it("opens a connection request in the Requests section", () => {
    expect(openPath("connections.request", "/connections", { request_id: "r/9" })).toBe("/connections?section=approvals&request=r%2F9");
  });

  it("opens anything else at its link, and the inbox when the link leaves the app", () => {
    expect(openPath("connections.request", "/connections", {})).toBe("/connections");
    expect(openPath("connections.approved", "/connections", { request_id: "r9" })).toBe("/connections");
    expect(openPath("chat.direct", "/chat/dm/10", null)).toBe("/chat/dm/10");
    expect(openPath(undefined, "https://elsewhere.example.com", undefined)).toBe("/notifications");
  });
});

describe("parsePayload", () => {
  it("reads the server's payload and survives junk", () => {
    const payload = parsePayload(JSON.stringify({ aps: { badge: 3, category: "CHAT_MESSAGE" }, omz: { id: "n1", url: "/chat" } }));
    expect(payload.aps?.badge).toBe(3);
    expect(payload.omz?.id).toBe("n1");
    expect(parsePayload("not json")).toEqual({});
    expect(parsePayload("42")).toEqual({});
    expect(parsePayload("null")).toEqual({});
  });
});

describe("isChatTarget", () => {
  it("accepts topics and direct messages only when complete", () => {
    expect(isChatTarget({ type: "stream", stream_id: 12, topic: "Q1 roadmap" })).toBe(true);
    expect(isChatTarget({ type: "private", recipients: ["a@example.com"], user_ids: [7] })).toBe(true);
    expect(isChatTarget({ type: "stream", stream_id: "12", topic: "x" })).toBe(false);
    expect(isChatTarget({ type: "stream", stream_id: 12 })).toBe(false);
    expect(isChatTarget({ type: "private", recipients: [1] })).toBe(false);
    expect(isChatTarget({ type: "private" })).toBe(false);
    expect(isChatTarget({ type: "group" })).toBe(false);
    expect(isChatTarget(null)).toBe(false);
  });
});

function deps(): ActionDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    markRead: vi.fn(async (ids: string[]) => {
      calls.push(`read ${ids.join(",")}`);
    }),
    sendChat: vi.fn(async (target, content: string) => {
      calls.push(`send ${JSON.stringify(target)} ${content}`);
    }),
    decide: vi.fn(async (id: string, decision: string) => {
      calls.push(`${decision} ${id}`);
    }),
    navigate: vi.fn((path: string) => {
      calls.push(`go ${path}`);
    }),
  };
}

const chatPayload = JSON.stringify({
  aps: { category: "CHAT_MESSAGE" },
  omz: { id: "n1", kind: "chat.mention", url: "/chat/channel/12/topic/Q1%20roadmap", chat: { type: "stream", stream_id: 12, topic: "Q1 roadmap" } },
});
const requestPayload = JSON.stringify({ omz: { id: "n2", kind: "connections.request", url: "/connections", data: { request_id: "r9" } } });
const docPayload = JSON.stringify({ omz: { id: "n3", kind: "docs.comment", url: "/docs/pages/4" } });
const action = (name: string, payload: string, text: string | null = null): PendingAction => ({ id: "a", action: name, text, payload });

describe("runAction", () => {
  it("opens the notification's page and marks it read", async () => {
    const d = deps();
    expect(await runAction(action("open", chatPayload), d)).toEqual({ ok: true, did: "opened" });
    expect(d.calls).toEqual(["go /chat/channel/12/topic/Q1%20roadmap", "read n1"]);
  });

  it("opens a request in Connections → Requests and a doc at its page", async () => {
    const d = deps();
    await runAction(action("open", requestPayload), d);
    await runAction(action("open", docPayload), d);
    expect(d.calls).toEqual(["go /connections?section=approvals&request=r9", "read n2", "go /docs/pages/4", "read n3"]);
  });

  it("opens the inbox when the link leaves the app", async () => {
    const d = deps();
    await runAction(action("open", JSON.stringify({ omz: { url: "https://elsewhere.example.com" } })), d);
    expect(d.calls).toEqual(["go /notifications"]);
  });

  it("replies into the topic, then marks read", async () => {
    const d = deps();
    expect(await runAction(action("reply", chatPayload, "  On it  "), d)).toEqual({ ok: true, did: "replied" });
    expect(d.calls).toEqual(['send {"type":"stream","stream_id":12,"topic":"Q1 roadmap"} On it', "read n1"]);
  });

  it("refuses an empty reply or one without a conversation", async () => {
    const d = deps();
    expect(await runAction(action("reply", chatPayload, "   "), d)).toEqual({ ok: false, error: "The reply was empty." });
    expect(await runAction(action("reply", requestPayload, "hi"), d)).toEqual({ ok: false, error: "This notification is not a chat message." });
    expect(d.calls).toEqual([]);
  });

  it("marks read", async () => {
    const d = deps();
    expect(await runAction(action("read", chatPayload), d)).toEqual({ ok: true, did: "read" });
    expect(d.calls).toEqual(["read n1"]);
  });

  it("approves and denies the request named in the payload", async () => {
    const d = deps();
    expect(await runAction(action("approve", requestPayload), d)).toEqual({ ok: true, did: "approved" });
    expect(await runAction(action("deny", requestPayload), d)).toEqual({ ok: true, did: "denied" });
    expect(d.calls).toEqual(["approve r9", "read n2", "deny r9", "read n2"]);
  });

  it("will not approve without a request id", async () => {
    const d = deps();
    expect(await runAction(action("approve", chatPayload), d)).toEqual({ ok: false, error: "The notification names no request." });
    expect(d.calls).toEqual([]);
  });

  it("reports a failed request instead of throwing", async () => {
    const d = deps();
    d.decide = async () => {
      throw new Error("already decided");
    };
    expect(await runAction(action("approve", requestPayload), d)).toEqual({ ok: false, error: "already decided" });
  });

  it("does nothing for a dismissal and skips marking without an id", async () => {
    const d = deps();
    expect(await runAction(action("dismiss", chatPayload), d)).toEqual({ ok: true, did: "nothing" });
    expect(await runAction(action("read", "{}"), d)).toEqual({ ok: true, did: "read" });
    expect(d.calls).toEqual([]);
  });
});
