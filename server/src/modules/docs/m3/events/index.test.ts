// Beyond the Rust tests: the SSE body against axum's `Sse` + `KeepAlive` bytes, and a client that goes away.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { sleep } from "../../sync.ts";
import { ANA, RW, TestDb, user } from "../search/fixture.ts";
import { KEEPALIVE_FRAME, sse, sseEvent } from "./index.ts";
import { live } from "./streams.ts";

const decoder = new TextDecoder();

// Every timer the code under test (this directory's index.ts: the feed and the SSE body) starts and has not
// cleared yet; the database driver's own timers are not counted.
const pending = new Set<unknown>();
const realSet = globalThis.setTimeout;
const realClear = globalThis.clearTimeout;

beforeEach(() => {
  pending.clear();
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = realSet(() => {
      pending.delete(id);
      fn(...args);
    }, ms);
    if (new Error().stack?.includes("/m3/events/index.ts") === true) pending.add(id);
    return id;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
    pending.delete(id);
    realClear(id);
  }) as typeof clearTimeout;
});

afterEach(() => {
  globalThis.setTimeout = realSet;
  globalThis.clearTimeout = realClear;
});

/** A feed whose frames the test hands out one by one. */
class Script {
  closed = 0;
  #waiting: ((value: string | null) => void) | null = null;
  #queue: (string | null)[] = [];

  next(): Promise<string | null> {
    const ready = this.#queue.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    return new Promise((resolve) => {
      this.#waiting = resolve;
    });
  }

  push(frame: string | null): void {
    const waiting = this.#waiting;
    this.#waiting = null;
    if (waiting === null) this.#queue.push(frame);
    else waiting(frame);
  }

  close(): void {
    this.closed += 1;
  }
}

interface ChunkReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
}

async function chunk(reader: ChunkReader): Promise<string | null> {
  const got = await reader.read();
  return got.done || got.value === undefined ? null : decoder.decode(got.value);
}

describe("events sse", () => {
  test("events and comments are axum's bytes", () => {
    expect(sseEvent("ready", "{}")).toBe("event: ready\ndata: {}\n\n");
    expect(sseEvent("resync", "{}")).toBe("event: resync\ndata: {}\n\n");
    expect(sseEvent("docs", '{"type":"page"}')).toBe('event: docs\ndata: {"type":"page"}\n\n');
    expect(sseEvent("docs", "a\nb\r\nc")).toBe("event: docs\ndata: a\ndata: b\rdata: \ndata: c\n\n");
    expect(sseEvent("docs", "")).toBe("event: docs\n\n");
    expect(KEEPALIVE_FRAME).toBe(": keepalive\n\n");
  });

  test("a quiet feed sends keepalives and an event resets their timer", async () => {
    const feed = new Script();
    const { body, stop } = sse(feed, 100, KEEPALIVE_FRAME);
    const reader = body.getReader();
    feed.push(sseEvent("ready", "{}"));
    expect(await chunk(reader)).toBe("event: ready\ndata: {}\n\n");
    const started = performance.now();
    expect(await chunk(reader)).toBe(": keepalive\n\n");
    expect(performance.now() - started).toBeGreaterThanOrEqual(90);
    const read = chunk(reader);
    await sleep(40);
    feed.push(sseEvent("docs", "{}"));
    expect(await read).toBe("event: docs\ndata: {}\n\n");
    // A feed that ends ends the body.
    feed.push(null);
    expect(await chunk(reader)).toBeNull();
    expect(feed.closed).toBe(1);
    stop();
    expect(feed.closed).toBe(1);
    expect(pending.size).toBe(0);
  });

  test("a client that goes away stops the feed and every timer", async () => {
    const feed = new Script();
    const { body } = sse(feed, 60_000, KEEPALIVE_FRAME);
    const reader = body.getReader();
    feed.push(sseEvent("ready", "{}"));
    expect(await chunk(reader)).toBe("event: ready\ndata: {}\n\n");
    const read = reader.read().catch(() => null);
    await sleep(20);
    expect(pending.size).toBe(1);
    await reader.cancel();
    await read;
    await sleep(20);
    expect(feed.closed).toBe(1);
    expect(pending.size).toBe(0);
  });

  test(
    "the stream answers with axum's headers and leaves nothing running once its request is aborted",
    async () => {
      const db = await TestDb.create();
      if (db === null) return;
      try {
        const gone = new AbortController();
        const response = await db.respond(
          user(ANA, RW),
          new Request("http://localhost/api/v1/docs/events", { signal: gone.signal }),
        );
        expect(response.status).toBe(200);
        expect([...response.headers.entries()]).toEqual([
          ["cache-control", "no-cache"],
          ["content-type", "text/event-stream"],
          ["x-accel-buffering", "no"],
        ]);
        const reader = (response.body as ReadableStream<Uint8Array>).getReader();
        expect(await chunk(reader)).toBe("event: ready\ndata: {}\n\n");
        const read = reader.read().catch(() => null);
        await sleep(50);
        expect(live(db.state)).toBe(1);
        // The feed waits on its revalidation timer and the body on its keepalive timer.
        expect(pending.size).toBeGreaterThanOrEqual(2);
        gone.abort();
        await sleep(50);
        expect(live(db.state)).toBe(0);
        expect(pending.size).toBe(0);
        await reader.cancel().catch(() => undefined);
        await read;
      } finally {
        await db.close();
      }
    },
    60_000,
  );
});
