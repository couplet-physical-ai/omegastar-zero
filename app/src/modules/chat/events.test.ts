import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { calls, replies, answer } = vi.hoisted(() => {
  const log: { method: string; path: string; body?: unknown }[] = [];
  const queued: Record<string, (() => unknown)[]> = {};
  const reply = (method: string, path: string, body?: unknown) => {
    log.push({ method, path, body });
    const key = `${method} ${path.split("?")[0]}`;
    const next = queued[key]?.shift();
    if (!next) return new Promise(() => undefined);
    try {
      return Promise.resolve(next());
    } catch (error) {
      return Promise.reject(error);
    }
  };
  return { calls: log, replies: queued, answer: reply };
});

vi.mock("../../api/client", () => {
  class ApiError extends Error {
    status: number;
    code: string;
    hint = "";
    constructor(status: number, code: string, message: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  }
  return {
    ApiError,
    api: {
      get: (path: string, query?: Record<string, string>) => answer("GET", `${path}?${new URLSearchParams(query).toString()}`),
      post: (path: string, body?: unknown) => answer("POST", path, body),
      patch: (path: string, body?: unknown) => answer("PATCH", path, body),
      del: (path: string) => answer("DELETE", path),
      upload: (path: string) => answer("UPLOAD", path),
    },
  };
});

const { ApiError } = await import("../../api/client");
const { backoff, lastEventId, startEventLoop } = await import("./events");
const { chatErrorMessage, encodeParams, isBadQueue } = await import("./zulip");

const registerReply = (queue: string, last = -1) => () => ({ queue_id: queue, last_event_id: last, user_id: 8 });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(replies)) delete replies[key];
});

afterEach(() => {
  vi.useRealTimers();
});

describe("helpers", () => {
  it("tracks the highest event id", () => {
    expect(lastEventId([{ id: 3 }, { id: 7 }, { id: 5 }, { type: "x" }], 2)).toBe(7);
    expect(lastEventId([], 4)).toBe(4);
    expect(lastEventId([{ id: 1 }], 4)).toBe(4);
  });

  it("backs off exponentially up to 30 seconds", () => {
    expect([0, 1, 2, 3, 6, 10].map(backoff)).toEqual([1000, 1000, 2000, 4000, 30000, 30000]);
  });

  it("encodes params like the chat server expects", () => {
    expect(encodeParams({ a: "x", b: 2, c: [1, 2], d: { e: true }, f: undefined, g: false })).toEqual({
      a: "x",
      b: "2",
      c: "[1,2]",
      d: '{"e":true}',
      g: "false",
    });
  });

  it("extracts chat server error text and queue errors", () => {
    const bad = new ApiError(400, "http_400", '{"result":"error","msg":"Bad event queue ID: q","code":"BAD_EVENT_QUEUE_ID"}');
    expect(isBadQueue(bad)).toBe(true);
    expect(chatErrorMessage(bad)).toBe("Bad event queue ID: q");
    expect(isBadQueue(new ApiError(400, "BAD_EVENT_QUEUE_ID", "gone"))).toBe(true);
    expect(isBadQueue(new ApiError(502, "http_502", "upstream"))).toBe(false);
    expect(isBadQueue(new Error("BAD_EVENT_QUEUE_ID"))).toBe(false);
    expect(chatErrorMessage(new ApiError(500, "x", "plain text"))).toBe("plain text");
    expect(chatErrorMessage(new ApiError(500, "x", '{"msg":""}'))).toBe('{"msg":""}');
    expect(chatErrorMessage(new Error("boom"))).toBe("boom");
    for (const code of ["chat_starting", "service_starting"]) {
      expect(chatErrorMessage(new ApiError(503, code, "starting"))).toBe("Chat is starting… try again in a few seconds.");
    }
    expect(chatErrorMessage("str")).toBe("str");
  });
});

describe("startEventLoop", () => {
  it("registers, polls with the last event id, skips heartbeats and re-registers on a bad queue", async () => {
    replies["POST /api/v1/chat/register"] = [registerReply("q1", 4), registerReply("q2", 0)];
    replies["GET /api/v1/chat/events"] = [
      () => ({ events: [{ id: 5, type: "message" }, { id: 6, type: "heartbeat" }] }),
      () => ({ events: [{ id: 7, type: "heartbeat" }] }),
      () => {
        throw new ApiError(400, "http_400", '{"code":"BAD_EVENT_QUEUE_ID","msg":"Bad event queue ID"}');
      },
      () => ({ events: [{ id: 1, type: "typing" }] }),
    ];
    const inits: string[] = [];
    const batches: unknown[][] = [];
    const statuses: string[] = [];
    const stop = startEventLoop({
      onInit: (d) => inits.push(d.queue_id),
      onEvents: (e) => batches.push(e.map((x) => x.type)),
      onStatus: (s) => statuses.push(s),
    });
    for (let i = 0; i < 20; i++) await flush();
    expect(inits).toEqual(["q1", "q2"]);
    expect(batches).toEqual([["message"], ["typing"]]);
    const polls = calls.filter((c) => c.method === "GET").map((c) => c.path.split("?")[1]);
    expect(polls).toEqual([
      "queue_id=q1&last_event_id=4",
      "queue_id=q1&last_event_id=6",
      "queue_id=q1&last_event_id=7",
      "queue_id=q2&last_event_id=0",
      "queue_id=q2&last_event_id=1",
    ]);
    expect(statuses[0]).toBe("connecting");
    expect(statuses).toContain("reconnecting");
    expect(statuses).toContain("live");
    const register = calls.find((c) => c.path === "/api/v1/chat/register")?.body as Record<string, unknown>;
    expect(register.apply_markdown).toBe(true);
    expect(register.event_types).toContain("message");
    stop();
    expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/v1/chat/events?queue_id=q2", body: undefined });
  });

  it("retries after other failures with backoff", async () => {
    vi.useFakeTimers();
    replies["POST /api/v1/chat/register"] = [
      () => {
        throw new ApiError(0, "network_error", "offline");
      },
      registerReply("q9"),
    ];
    const inits: string[] = [];
    const detail: string[] = [];
    const stop = startEventLoop({
      onInit: (d) => inits.push(d.queue_id),
      onEvents: () => undefined,
      onStatus: (s, d) => detail.push(`${s}:${d ?? ""}`),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(inits).toEqual([]);
    expect(detail).toContain("reconnecting:offline");
    await vi.advanceTimersByTimeAsync(1000);
    expect(inits).toEqual(["q9"]);
    stop();
  });

  it("waits calmly while chat is starting", async () => {
    vi.useFakeTimers();
    replies["POST /api/v1/chat/register"] = [
      () => {
        throw new ApiError(503, "chat_starting", "chat is starting");
      },
      () => {
        throw new ApiError(503, "chat_starting", "chat is starting");
      },
      registerReply("q7"),
    ];
    const inits: string[] = [];
    const statuses: string[] = [];
    const stop = startEventLoop({
      onInit: (d) => inits.push(d.queue_id),
      onEvents: () => undefined,
      onStatus: (s) => statuses.push(s),
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(statuses).toEqual(["connecting", "starting"]);
    await vi.advanceTimersByTimeAsync(4900);
    expect(statuses).toEqual(["connecting", "starting"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(statuses).toEqual(["connecting", "starting", "starting"]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(inits).toEqual(["q7"]);
    expect(statuses.slice(0, 4)).toEqual(["connecting", "starting", "starting", "live"]);
    expect(statuses).not.toContain("reconnecting");
    stop();
  });

  it("says when each registration starts and settles stop() once the queue is deleted", async () => {
    replies["POST /api/v1/chat/register"] = [registerReply("q1"), registerReply("q2")];
    replies["GET /api/v1/chat/events"] = [
      () => {
        throw new ApiError(400, "http_400", '{"code":"BAD_EVENT_QUEUE_ID","msg":"Bad event queue ID"}');
      },
    ];
    replies["DELETE /api/v1/chat/events"] = [() => ({ result: "success" })];
    const seen: string[] = [];
    const stop = startEventLoop({
      onRegistering: () => seen.push("registering"),
      onInit: (d) => seen.push(d.queue_id),
      onEvents: () => undefined,
      onStatus: () => undefined,
    });
    for (let i = 0; i < 10; i++) await flush();
    expect(seen).toEqual(["registering", "q1", "registering", "q2"]);
    let settled = false;
    const done = stop().then(() => (settled = true));
    expect(calls.at(-1)).toEqual({ method: "DELETE", path: "/api/v1/chat/events?queue_id=q2", body: undefined });
    await done;
    expect(settled).toBe(true);
  });

  it("deletes a queue whose registration finishes after stop", async () => {
    let release: (() => void) | null = null;
    replies["POST /api/v1/chat/register"] = [() => new Promise((resolve) => (release = () => resolve(registerReply("late")())))];
    replies["DELETE /api/v1/chat/events"] = [() => ({ result: "success" })];
    const inits: string[] = [];
    const stop = startEventLoop({ onInit: (d) => inits.push(d.queue_id), onEvents: () => undefined, onStatus: () => undefined });
    await flush();
    const done = stop();
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
    (release as (() => void) | null)?.();
    await done;
    expect(inits).toEqual([]);
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([{ method: "DELETE", path: "/api/v1/chat/events?queue_id=late", body: undefined }]);
    expect(calls.filter((c) => c.method === "GET")).toEqual([]);
  });

  it("stops quietly without a queue", async () => {
    const stop = startEventLoop({ onInit: () => undefined, onEvents: () => undefined, onStatus: () => undefined });
    stop();
    await flush();
    expect(calls.filter((c) => c.method === "DELETE")).toEqual([]);
  });
});
