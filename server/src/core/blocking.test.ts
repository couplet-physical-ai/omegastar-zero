import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { availableParallelism, cpus } from "node:os";
import { threadId as mainThread } from "node:worker_threads";

import { TASKS } from "../blocking-tasks.ts";
import {
  blockingCause,
  blockingInline,
  blockingPoolSize,
  blockingStats,
  INLINE_ENV,
  registry,
  runBlocking,
  setBlockingInline,
  shutdownBlocking,
  workerUrl,
} from "./blocking.ts";
import { OmzError } from "./error.ts";

afterEach(() => setBlockingInline(undefined));
afterAll(() => shutdownBlocking());

function one(): number {
  return 1;
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("pool", () => {
  // Workers even when the environment asks for inline mode.
  beforeEach(() => setBlockingInline(false));

  test("size is one worker per core but one, at least two", () => {
    expect(blockingPoolSize()).toBe(Math.max(2, availableParallelism() - 1));
  });

  test("size still counts the cores when a library replaced navigator", () => {
    const saved = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { language: "en-US" }, configurable: true, writable: true });
    try {
      expect(blockingPoolSize()).toBe(Math.max(2, cpus().length - 1));
    } finally {
      if (saved === undefined) Reflect.deleteProperty(globalThis, "navigator");
      else Object.defineProperty(globalThis, "navigator", saved);
    }
    expect(blockingPoolSize()).toBe(Math.max(2, availableParallelism() - 1));
  });

  test("a busy task does not block a timer on the main thread", async () => {
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 10);
    const started = performance.now();
    const result = await runBlocking<{ threadId: number }>("core.spin", { ms: 400 });
    const elapsed = performance.now() - started;
    clearInterval(timer);
    expect(result.threadId).not.toBe(mainThread);
    expect(elapsed).toBeGreaterThanOrEqual(390);
    // A main-thread loop would have let no tick through.
    expect(ticks).toBeGreaterThanOrEqual(10);
  });

  test("tasks run in parallel on separate workers", async () => {
    await shutdownBlocking();
    // Start two workers first. Loading each module's task list can take a second on a busy host.
    // The echo call waits for worker two while the spin keeps worker one busy.
    await Promise.all([runBlocking("core.spin", { ms: 1000 }), runBlocking("core.echo", 0)]);
    // The counter records the greatest number of concurrent spins, independent of elapsed time.
    // A busy host may start the second spin after the first ends, so each attempt doubles duration until both overlap.
    // A sequential pool never records two active spins.
    let most = 0;
    for (let ms = 400; most < 2 && ms <= 6400; ms *= 2) {
      const counter = new Int32Array(new SharedArrayBuffer(8));
      const spin = () => runBlocking<{ threadId: number }>("core.spin", { ms, counter });
      const results = await Promise.all([spin(), spin()]);
      expect(new Set(results.map((r) => r.threadId)).size).toBe(2);
      expect(Atomics.load(counter, 0)).toBe(0);
      most = Atomics.load(counter, 1);
    }
    // Both ran at the same time.
    expect(most).toBe(2);
  }, 30_000);

  test("results come back", async () => {
    const args = { text: "héllo", list: [1, null, { deep: true }], map: new Map([["a", 1]]), when: new Date(0), big: 12n };
    const result = await runBlocking<{ args: typeof args; threadId: number }>("core.echo", args);
    expect(result.args).toEqual(args);
    expect(result.threadId).not.toBe(mainThread);
  });

  test("Uint8Array transfers both ways", async () => {
    const bytes = new Uint8Array(1 << 20).map((_, i) => i % 251);
    const want = bytes.toReversed();
    const back = await runBlocking<Uint8Array>("core.reverse", { bytes }, { transfer: [bytes.buffer] });
    // The transfer detaches the caller's buffer.
    expect(bytes.byteLength).toBe(0);
    expect(back).toBeInstanceOf(Uint8Array);
    expect(back).toEqual(want);
  });

  test("errors keep their name and message and carry the marker", async () => {
    for (const async of [false, true]) {
      const error = await caught(runBlocking("core.fail", { name: "RangeError", message: "out of range", async }));
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).name).toBe("RangeError");
      expect((error as Error).message).toBe("out of range");
      const cause = blockingCause(error);
      expect(cause?.blockingTask).toBe("core.fail");
      expect(cause?.stack).toContain("out of range");
    }
  });

  test("an OmzError comes back as an OmzError", async () => {
    const error = await caught(runBlocking("core.fail", { code: "doc_conflict", message: "the page moved on" }));
    expect(error).toBeInstanceOf(OmzError);
    const omz = error as OmzError;
    expect(omz.name).toBe("OmzError");
    expect(omz.kind).toBe("conflict");
    expect(omz.code).toBe("doc_conflict");
    expect(omz.message).toBe("the page moved on");
    expect(blockingCause(omz)?.blockingTask).toBe("core.fail");
  });

  test("an unknown task fails", async () => {
    for (const name of ["core.nope", "nope", "toString", "__proto__"]) {
      const error = await caught(runBlocking(name, {}));
      expect((error as Error).message).toBe(`unknown blocking task "${name}"`);
    }
  });

  test("arguments or results that cannot be cloned fail", async () => {
    const error = await caught(runBlocking("core.echo", { f: () => 1 }));
    expect((error as Error).name).toBe("DataCloneError");
    // tinypool cannot post the result: that worker ends and the call fails with the DataCloneError.
    const back = await caught(runBlocking("core.uncloneable", {}));
    expect((back as Error).name).toBe("DataCloneError");
    expect(blockingCause(back)?.blockingTask).toBe("core.uncloneable");
    // The pool is still fine.
    expect(await runBlocking<{ args: number }>("core.echo", 7)).toMatchObject({ args: 7 });
  });

  test("the pool never runs more tasks at once than its size", async () => {
    await shutdownBlocking();
    const size = blockingPoolSize();
    const counter = new Int32Array(new SharedArrayBuffer(8));
    const runs = Array.from({ length: size * 2 + 3 }, () => runBlocking<{ threadId: number }>("core.spin", { ms: 80, counter }));
    expect(blockingStats()).toEqual({ workers: size, busy: size, queued: size + 3 });
    const results = await Promise.all(runs);
    expect(Atomics.load(counter, 0)).toBe(0);
    expect(Atomics.load(counter, 1)).toBeLessThanOrEqual(size);
    expect(Atomics.load(counter, 1)).toBeGreaterThanOrEqual(2);
    expect(new Set(results.map((r) => r.threadId)).size).toBeLessThanOrEqual(size);
    expect(blockingStats()).toEqual({ workers: size, busy: 0, queued: 0 });
  });

  test("a crashed worker fails its task and is replaced", async () => {
    for (const how of ["exit", "throw"] as const) {
      await shutdownBlocking();
      const error = await caught(runBlocking("core.crash", { how }));
      expect((error as Error).message).toBe(how === "exit" ? "Worker exited unexpectedly (exit code 3)" : "crashed on purpose");
      expect(blockingCause(error)?.blockingTask).toBe("core.crash");
      // The dead worker is gone; tinypool keeps one worker up.
      expect(blockingStats()).toEqual({ workers: 1, busy: 0, queued: 0 });
      expect(await runBlocking<{ args: string }>("core.echo", how)).toMatchObject({ args: how });
    }
  });

  test("tasks queued behind a crash still run", async () => {
    await shutdownBlocking();
    const size = blockingPoolSize();
    const crashes = Array.from({ length: size }, () => caught(runBlocking("core.crash", { how: "exit" })));
    const after = runBlocking<{ args: number }>("core.echo", 1);
    expect(blockingStats().queued).toBe(1);
    await Promise.all(crashes);
    expect(await after).toMatchObject({ args: 1 });
  });

  test("abort fails a queued or a running task", async () => {
    await shutdownBlocking();
    const already = AbortSignal.abort(new Error("already"));
    expect(((await caught(runBlocking("core.echo", 1, { signal: already }))) as Error).message).toBe("already");

    const size = blockingPoolSize();
    const busy = Array.from({ length: size }, () => runBlocking("core.spin", { ms: 300 }));
    const queued = new AbortController();
    const waiting = caught(runBlocking("core.echo", 1, { signal: queued.signal }));
    queued.abort(new Error("not needed"));
    expect(((await waiting) as Error).message).toBe("not needed");
    expect(blockingStats().queued).toBe(0);
    await Promise.all(busy);

    const running = new AbortController();
    const started = performance.now();
    const long = caught(runBlocking("core.spin", { ms: 10_000 }, { signal: running.signal }));
    await Bun.sleep(50);
    running.abort(new Error("too slow"));
    expect(((await long) as Error).message).toBe("too slow");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(blockingStats().busy).toBe(0);
    expect(await runBlocking<{ args: number }>("core.echo", 2)).toMatchObject({ args: 2 });
  });

  test("shutdown fails what is running and queued, and the pool starts again", async () => {
    const size = blockingPoolSize();
    const runs = Array.from({ length: size + 2 }, () => caught(runBlocking("core.spin", { ms: 5000 })));
    await Bun.sleep(20);
    const started = performance.now();
    await shutdownBlocking();
    expect(performance.now() - started).toBeLessThan(2000);
    for (const error of await Promise.all(runs)) expect((error as Error).message).toBe("Terminating worker thread");
    expect(blockingStats()).toEqual({ workers: 0, busy: 0, queued: 0 });
    expect(await runBlocking<{ args: number }>("core.echo", 3)).toMatchObject({ args: 3 });
    await shutdownBlocking();
    await shutdownBlocking();
  });
});

describe("inline", () => {
  test("follows OMZ_BLOCKING_INLINE unless forced", () => {
    const before = process.env[INLINE_ENV];
    try {
      process.env[INLINE_ENV] = "1";
      expect(blockingInline()).toBe(true);
      setBlockingInline(false);
      expect(blockingInline()).toBe(false);
      setBlockingInline(undefined);
      delete process.env[INLINE_ENV];
      expect(blockingInline()).toBe(false);
    } finally {
      if (before === undefined) delete process.env[INLINE_ENV];
      else process.env[INLINE_ENV] = before;
    }
  });

  test("runs on the main thread with the same results and errors", async () => {
    setBlockingInline(true);
    const result = await runBlocking<{ args: { a: number[] }; threadId: number }>("core.echo", { a: [1, 2] });
    expect(result).toEqual({ args: { a: [1, 2] }, threadId: mainThread });
    expect(blockingStats().workers).toBe(0);

    const error = await caught(runBlocking("core.fail", { name: "TypeError", message: "bad", async: true }));
    expect((error as Error).name).toBe("TypeError");
    expect((error as Error).message).toBe("bad");
    expect(blockingCause(error)?.blockingTask).toBe("core.fail");
    expect(await caught(runBlocking("core.fail", { code: "c", message: "m" }))).toBeInstanceOf(OmzError);
    expect(((await caught(runBlocking("core.nope", {}))) as Error).message).toBe('unknown blocking task "core.nope"');
    expect(((await caught(runBlocking("core.uncloneable", {}))) as Error).name).toBe("DataCloneError");

    const bytes = Uint8Array.of(1, 2, 3);
    expect(await runBlocking<Uint8Array>("core.reverse", { bytes }, { transfer: [bytes.buffer] })).toEqual(Uint8Array.of(3, 2, 1));
    expect(bytes.byteLength).toBe(0);
  });
});

describe("registry", () => {
  test("names each task <module>.<task>", () => {
    expect(Object.keys(registry({ a: { x: one, y: one }, b: { x: one } }))).toEqual(["a.x", "a.y", "b.x"]);
    expect(Object.keys(TASKS)).toContain("core.echo");
  });

  test("the worker url points at the worker from source and in a compiled executable", () => {
    expect(workerUrl().href).toBe(new URL("./blocking-worker.ts", import.meta.url).href);
    // tinypool's worker entry, src/entry/worker.ts, which re-exports blocking-worker.ts.
    expect(workerUrl("file:///$bunfs/root/omzero").pathname).toBe("/$bunfs/root/entry/worker.js");
  });
});
