import { afterEach, describe, expect, it } from "vitest";

import { useTransport } from "../api/client";
import { type Transport, webTransport } from "../api/transport";
import { decideRequest, sendChat } from "./actions";
import { notifyApi, parseEvent, photoPath } from "./api";

interface Call {
  method: string;
  path: string;
  body: unknown;
}

const encoder = new TextEncoder();

/** Answers every request with `answer` and records it; `events` feeds the stream. */
function server(answer: unknown = {}, events: string[] = []): Call[] {
  const calls: Call[] = [];
  const transport: Transport = {
    request: async (method, path, _headers, body) => {
      calls.push({ method, path, body: body ? JSON.parse(new TextDecoder().decode(body)) : undefined });
      return { status: 200, contentType: "application/json", body: encoder.encode(JSON.stringify(answer)) };
    },
    stream: (path, _headers, onText) => {
      calls.push({ method: "STREAM", path, body: undefined });
      for (const chunk of events) onText(chunk);
      return () => undefined;
    },
    url: (path) => path,
  };
  useTransport(transport);
  return calls;
}

afterEach(() => useTransport(webTransport));

describe("parseEvent", () => {
  const item = { id: "n1", kind: "chat.direct", title: "Mara Okafor", body: "Hi", url: "/chat/dm/7", created_at: "2026-12-10T00:00:00Z", read_at: null };

  it("tells inbox items from unread counts", () => {
    expect(parseEvent(item)).toEqual({ type: "notification", item });
    expect(parseEvent({ unread_count: 4 })).toEqual({ type: "unread", unread_count: 4 });
  });

  it("ignores anything else", () => {
    expect(parseEvent(null)).toBeNull();
    expect(parseEvent("ping")).toBeNull();
    expect(parseEvent({ unread_count: "4" })).toBeNull();
    expect(parseEvent({ id: "n1", kind: "chat.direct" })).toBeNull();
  });
});

describe("notifyApi", () => {
  it("calls the contract's paths", async () => {
    const calls = server({ items: [{ id: "d1" }], next_cursor: null, unread_count: 0 });
    await notifyApi.registerDevice({ platform: "ios", token: "ab", bundle_id: "org.example.app", environment: "sandbox", name: "Phone" });
    expect(await notifyApi.devices()).toEqual([{ id: "d1" }]);
    await notifyApi.removeDevice("d 1");
    await notifyApi.inbox({ unread: true, cursor: "c1" });
    await notifyApi.inbox();
    await notifyApi.markRead({ ids: ["n1"] });
    await notifyApi.markRead({ all: true });
    await notifyApi.preferences();
    await notifyApi.savePreferences({ chat_direct: false, chat_mention: true, chat_followed: true, connections: true, docs: true, passwords: true, access: true, modules: true, server: true, quiet_hours: null });
    await notifyApi.apns();
    await notifyApi.saveApns({ team_id: "T", key_id: "K", bundle_id: "B", environment: "production" });
    await notifyApi.clearApns();
    await notifyApi.test();
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/v1/notify/devices",
      "GET /api/v1/notify/devices",
      "DELETE /api/v1/notify/devices/d%201",
      "GET /api/v1/notify/inbox?unread=true&cursor=c1",
      "GET /api/v1/notify/inbox",
      "POST /api/v1/notify/inbox/read",
      "POST /api/v1/notify/inbox/read",
      "GET /api/v1/notify/preferences",
      "PUT /api/v1/notify/preferences",
      "GET /api/v1/notify/apns",
      "PUT /api/v1/notify/apns",
      "DELETE /api/v1/notify/apns",
      "POST /api/v1/notify/test",
    ]);
    expect(calls[0]?.body).toEqual({ platform: "ios", token: "ab", bundle_id: "org.example.app", environment: "sandbox", name: "Phone" });
    expect(calls[5]?.body).toEqual({ ids: ["n1"] });
    expect(calls[6]?.body).toEqual({ all: true });
  });

  it("follows the event stream", () => {
    server({}, ['event: unread\ndata: {"unread_count":2}\n\n', 'event: notification\ndata: {"id":"n1","kind":"test","title":"Test"}\n\n', "data: junk\n\n"]);
    const seen: unknown[] = [];
    const stop = notifyApi.events((event) => seen.push(event));
    stop();
    expect(seen).toEqual([
      { type: "unread", unread_count: 2 },
      { type: "notification", item: { id: "n1", kind: "test", title: "Test" } },
    ]);
  });

  it("builds photo paths", () => {
    expect(photoPath("a b")).toBe("/api/v1/people/a%20b/photo");
  });
});

describe("chat replies and request decisions", () => {
  it("sends into a topic", async () => {
    const calls = server();
    await sendChat({ type: "stream", stream_id: 12, topic: "Q1 roadmap" }, "On it");
    expect(calls).toEqual([{ method: "POST", path: "/api/v1/chat/messages", body: { type: "stream", to: 12, topic: "Q1 roadmap", content: "On it" } }]);
  });

  it("sends a direct message to user ids, or to addresses when there are none", async () => {
    const calls = server();
    await sendChat({ type: "private", recipients: ["mara@example.com"], user_ids: [9] }, "Yes");
    await sendChat({ type: "private", recipients: ["mara@example.com"], user_ids: [] }, "Yes");
    await sendChat({ type: "private", recipients: ["mara@example.com"] }, "Yes");
    expect(calls.map((call) => call.body)).toEqual([
      { type: "direct", to: [9], content: "Yes" },
      { type: "direct", to: ["mara@example.com"], content: "Yes" },
      { type: "direct", to: ["mara@example.com"], content: "Yes" },
    ]);
  });

  it("approves or denies a connection request", async () => {
    const calls = server();
    await decideRequest("r/9", "approve");
    await decideRequest("r9", "deny");
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /api/v1/connections/requests/r%2F9/approve",
      "POST /api/v1/connections/requests/r9/deny",
    ]);
  });
});
