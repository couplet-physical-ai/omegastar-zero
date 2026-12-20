import { describe, expect, it } from "vitest";

import { kindOf, Relay, type ShareEnv, sharedStreams, streamName } from "./sharedStream";
import type { Transport } from "./transport";

/** Tabs of one origin: exclusive Web Locks granted in request order, BroadcastChannels that deliver asynchronously. */
function origin() {
  const held = new Map<string, boolean>();
  const waiting = new Map<string, Array<() => void>>();
  const channels = new Set<{ name: string; port: FakeChannel }>();

  class FakeChannel {
    private listeners = new Set<(event: MessageEvent) => void>();
    closed = false;
    constructor(readonly name: string) {
      channels.add({ name, port: this });
    }
    postMessage(data: unknown) {
      if (this.closed) throw new Error("closed");
      for (const { name, port } of channels) {
        if (port === this || name !== this.name || port.closed) continue;
        queueMicrotask(() => {
          if (!port.closed) port.deliver(data);
        });
      }
    }
    deliver(data: unknown) {
      for (const listener of this.listeners) listener({ data } as MessageEvent);
    }
    addEventListener(_type: "message", listener: (event: MessageEvent) => void) {
      this.listeners.add(listener);
    }
    removeEventListener(_type: "message", listener: (event: MessageEvent) => void) {
      this.listeners.delete(listener);
    }
    close() {
      this.closed = true;
    }
  }

  const grant = (name: string) => {
    if (held.get(name)) return;
    const next = waiting.get(name)?.shift();
    if (next) next();
  };
  const locks: ShareEnv["locks"] = {
    request: ((name: string, options: { signal?: AbortSignal }, callback: (lock: Lock | null) => Promise<unknown> | unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const run = () => {
          held.set(name, true);
          Promise.resolve(callback({ name, mode: "exclusive" } as Lock)).then(
            (value) => {
              held.set(name, false);
              resolve(value);
              grant(name);
            },
            (error) => {
              held.set(name, false);
              reject(error);
              grant(name);
            },
          );
        };
        const queue = waiting.get(name) ?? [];
        waiting.set(name, queue);
        queue.push(run);
        options.signal?.addEventListener("abort", () => {
          const at = queue.indexOf(run);
          if (at >= 0) {
            queue.splice(at, 1);
            reject(new DOMException("aborted", "AbortError"));
          }
        });
        grant(name);
      })) as ShareEnv["locks"]["request"],
  };
  const env: ShareEnv = { locks, channel: (name) => new FakeChannel(name) as unknown as BroadcastChannel };
  return { env, held };
}

/** A stand-in server: every open stream, what it was opened with, and a way to send it text or end it. */
function server() {
  const open: Array<{ path: string; send: (text: string) => void; end: (error?: unknown) => void; stopped: boolean }> = [];
  const inner: Transport["stream"] = (path, _headers, onText, onEnd) => {
    const stream = {
      path,
      send: onText,
      end: (error?: unknown) => {
        stream.stopped = true;
        onEnd(error);
      },
      stopped: false,
    };
    open.push(stream);
    return () => {
      stream.stopped = true;
    };
  };
  const live = () => open.filter((stream) => !stream.stopped);
  return { inner, open, live };
}

const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

describe("sharedStreams", () => {
  it("opens one stream for every tab and hands every tab whole events", async () => {
    const { env } = origin();
    const srv = server();
    const stream = sharedStreams(srv.inner, () => env);
    const a: string[] = [];
    const b: string[] = [];
    stream("/api/v1/notify/events", {}, (text) => a.push(text), () => undefined);
    await settle();
    stream("/api/v1/notify/events", {}, (text) => b.push(text), () => undefined);
    await settle();
    expect(srv.open).toHaveLength(1);
    srv.open[0]!.send('event: notification\ndata: {"id":');
    srv.open[0]!.send('"n1"}\n\nevent: unr');
    await settle();
    expect(a.join("")).toBe('event: notification\ndata: {"id":"n1"}\n\nevent: unr');
    expect(b).toEqual(['event: notification\ndata: {"id":"n1"}\n\n']);
  });

  it("replays the latest greeting to a tab that joins an open stream, and only to it", async () => {
    const { env } = origin();
    const srv = server();
    const stream = sharedStreams(srv.inner, () => env);
    const first: string[] = [];
    stream("/api/v1/notify/events", {}, () => undefined, () => undefined);
    await settle();
    stream("/api/v1/notify/events", {}, (text) => first.push(text), () => undefined);
    await settle();
    srv.open[0]!.send('event: unread\ndata: {"unread_count":3}\n\n');
    srv.open[0]!.send('event: notification\ndata: {"id":"n2"}\n\nevent: unread\ndata: {"unread_count":4}\n\n');
    await settle();
    const late: string[] = [];
    stream("/api/v1/notify/events", {}, (text) => late.push(text), () => undefined);
    await settle();
    expect(late).toEqual(['event: unread\ndata: {"unread_count":4}\n\n']);
    expect(first.join("")).not.toContain("unread_count\":4}\n\nevent: unread");
    expect(first.filter((text) => text.includes('"unread_count":4'))).toHaveLength(1);
  });

  it("moves the stream to a waiting tab when the holding tab stops", async () => {
    const { env } = origin();
    const srv = server();
    const stream = sharedStreams(srv.inner, () => env);
    const b: string[] = [];
    let bEnded = false;
    const stopA = stream("/api/v1/drive/events", {}, () => undefined, () => undefined);
    await settle();
    stream("/api/v1/drive/events", {}, (text) => b.push(text), () => (bEnded = true));
    await settle();
    expect(srv.live()).toHaveLength(1);
    stopA();
    await settle();
    expect(srv.open[0]!.stopped).toBe(true);
    expect(srv.live()).toHaveLength(1);
    srv.live()[0]!.send('data: {"item_id":"x"}\n\n');
    await settle();
    expect(b).toEqual(['data: {"item_id":"x"}\n\n']);
    expect(bEnded).toBe(false);
  });

  it("ends only the holding tab's stream when the server drops it; a waiting tab reconnects", async () => {
    const { env } = origin();
    const srv = server();
    const stream = sharedStreams(srv.inner, () => env);
    const ended: string[] = [];
    stream("/api/v1/tasks/events", {}, () => undefined, () => ended.push("a"));
    await settle();
    stream("/api/v1/tasks/events", {}, () => undefined, () => ended.push("b"));
    await settle();
    srv.open[0]!.end(new Error("dropped"));
    await settle();
    expect(ended).toEqual(["a"]);
    expect(srv.open).toHaveLength(2);
    expect(srv.live()).toHaveLength(1);
  });

  it("lets go of a tab that stops before it got the stream", async () => {
    const { env, held } = origin();
    const srv = server();
    const stream = sharedStreams(srv.inner, () => env);
    const stopA = stream("/api/v1/sign/events", {}, () => undefined, () => undefined);
    await settle();
    const stopB = stream("/api/v1/sign/events", {}, () => undefined, () => undefined);
    await settle();
    stopB();
    stopA();
    await settle();
    expect(srv.open).toHaveLength(1);
    expect(srv.live()).toHaveLength(0);
    expect(held.get(streamName("/api/v1/sign/events"))).toBe(false);
  });

  it("keeps separate streams per path, and its own stream for a request with headers or no sharing", async () => {
    const { env } = origin();
    const srv = server();
    const shared = sharedStreams(srv.inner, () => env);
    shared("/api/v1/notify/events", {}, () => undefined, () => undefined);
    shared("/api/v1/drive/events", {}, () => undefined, () => undefined);
    shared("/api/v1/docs/events", { "Last-Event-ID": "7" }, () => undefined, () => undefined);
    shared("/api/v1/docs/events", { "Last-Event-ID": "7" }, () => undefined, () => undefined);
    await settle();
    expect(srv.open.map((stream) => stream.path).toSorted()).toEqual(["/api/v1/docs/events", "/api/v1/docs/events", "/api/v1/drive/events", "/api/v1/notify/events"]);
    const plain = sharedStreams(srv.inner, () => null);
    plain("/api/v1/notify/events", {}, () => undefined, () => undefined);
    plain("/api/v1/notify/events", {}, () => undefined, () => undefined);
    expect(srv.open).toHaveLength(6);
  });
});

describe("Relay", () => {
  it("cuts text into whole events across chunks and line endings", () => {
    const relay = new Relay();
    expect(relay.take("event: ready\r")).toBe("");
    expect(relay.take("\n\r\n: keep-alive\n\nda")).toBe("event: ready\n\n: keep-alive\n\n");
    expect(relay.take('ta: {"type":"tree"}\n\n')).toBe('data: {"type":"tree"}\n\n');
    expect(relay.greeting()).toBe("event: ready\n\n");
  });

  it("names kinds by event name and JSON type", () => {
    expect(kindOf("event: ready")).toBe("ready|");
    expect(kindOf('data: {"type":"page","op":"content"}')).toBe("message|page");
    expect(kindOf(": keep-alive")).toBeNull();
  });
});
