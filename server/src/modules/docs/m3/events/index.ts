/**
 * `GET /api/v1/docs/events`: server-sent events. `ready` first, then `docs` frames this caller may see at the moment
 * each is sent, `resync` after a gap, and keepalive comments.
 */

import { type Context, Hono } from "hono";

import { Actor, type AppState, type OmzEnv } from "../../../../core/index.ts";
import { Caller, type Origin } from "../../caller.ts";
import { type Hub, hub, type Stopping } from "../../hub.ts";
import { credential, samePrincipal } from "../../live.ts";
import { Notify } from "../../sync.ts";
import * as streams from "./streams.ts";

export * as filter from "./filter.ts";
export * as streams from "./streams.ts";
export { Wire } from "./filter.ts";

/** Comment lines keep proxies from closing an idle stream. */
export const KEEPALIVE = 15_000; // ms
/** How often a stream re-resolves its credential: new keys apply; a revoked credential or an inactive person ends it. */
export const REVALIDATE = 300_000; // ms

/** The keepalive comment exactly as axum's `KeepAlive::new().text("keepalive")` writes it. */
export const KEEPALIVE_FRAME = ": keepalive\n\n";

export function routes(state: AppState): Hono<OmzEnv> {
  const app = new Hono<OmzEnv>();
  app.get("/api/v1/docs/events", (c) => eventsGet(c, state));
  return app;
}

/** `docs.events`: Stream Docs changes you can see as server-sent events. */
export async function eventsGet(c: Context<OmzEnv>, state: AppState): Promise<Response> {
  // Extractor order: State, Actor (never fails), HeaderMap (never fails), Caller.
  const actor = (c.get("actor") as Actor | undefined) ?? Actor.anonymous();
  const headers = c.req.raw.headers;
  const caller = await Caller.extract(c, state);
  caller.read();
  const joined = streams.join(state, caller.personId(), caller.keys());
  let body: ReadableStream<Uint8Array>;
  let stop: () => void;
  try {
    const docsHub = hub(state);
    const stopping = docsHub.stopping();
    const every = revalidateEvery(state);
    const check = new Revalidate(state, credential(headers), actor, caller.origin(), caller.personId());
    ({ body, stop } = sse(new Feed(docsHub, joined, stopping, check, every), KEEPALIVE, KEEPALIVE_FRAME));
  } catch (error) {
    joined.drop();
    throw error;
  }
  // A client that goes away drops the stream, as hyper drops axum's body: every timer and wait ends with it.
  const signal = c.req.raw.signal;
  if (signal.aborted) {
    stop();
  } else {
    signal.addEventListener("abort", stop, { once: true });
  }
  // axum's Sse sets content-type and cache-control; the handler sets cache-control again and x-accel-buffering.
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    },
  });
}

/** How often a server's streams re-check their credential: [`REVALIDATE`] unless set before the first stream. */
export class RevalidateEvery {
  constructor(readonly value: number) {}
}

function revalidateEvery(state: AppState): number {
  return state.extension(RevalidateEvery, () => new RevalidateEvery(REVALIDATE)).value;
}

class Revalidate {
  constructor(
    readonly state: AppState,
    readonly cred: Headers,
    readonly actor: Actor,
    readonly origin: Origin,
    readonly person: string,
  ) {}

  // Fresh principals, never the cache: a revoked credential, another principal or an inactive person ends it.
  async stillValid(sub: streams.Sub): Promise<boolean> {
    let now: Actor;
    try {
      now = await this.state.authenticator()(this.state, this.cred);
    } catch {
      return false;
    }
    if (!samePrincipal(now, this.actor)) {
      return false;
    }
    let c: Caller;
    try {
      c = await Caller.resolveFresh(this.state, now, this.origin);
    } catch {
      return false;
    }
    let readable = true;
    try {
      c.read();
    } catch {
      readable = false;
    }
    if (readable && c.personId() === this.person) {
      sub.setKeys(c.keys());
      return true;
    }
    return false;
  }
}

/** One SSE event as axum's `Event::default().event(name).data(data)` finalizes it. */
export function sseEvent(name: string, data: string): string {
  let out = `event: ${name}\n`;
  if (data.length > 0) {
    // Every `\n` or `\r` in the data is kept and starts a new `data: ` line.
    out += `data: ${data.replace(/[\n\r]/g, (d) => `${d}data: `)}\n`;
  }
  return `${out}\n`;
}

/** A wait kept across select rounds (tokio futures that lose a `select!` leave their value where it was). */
class Pending<T> {
  done = false;
  value: T | undefined;

  constructor(promise: Promise<T>, onDone: () => void) {
    void promise.then((value) => {
      this.done = true;
      this.value = value;
      onDone();
    });
  }
}

type Step = { kind: "Send"; event: string } | { kind: "Idle" } | { kind: "Check" } | { kind: "End" };

/** tokio's `Interval` slack before a tick counts as missed. */
const MISSED_SLACK = 5; // ms

// One wait on each server's stop for all its open feeds, so a closed stream leaves nothing behind.
const feedsOf = new WeakMap<Hub, Set<Feed>>();

function watchStop(docsHub: Hub): Set<Feed> {
  let live = feedsOf.get(docsHub);
  if (live === undefined) {
    const feeds = new Set<Feed>();
    live = feeds;
    feedsOf.set(docsHub, feeds);
    void docsHub
      .stopping()
      .wait()
      .then(() => {
        for (const feed of feeds) {
          feed.stopped = true;
          feed.signal.notifyOne();
        }
      });
  }
  return live;
}

/** The event stream of one connection: `ready`, then frames, `resync` after a lag, until stop or a failed check. */
class Feed {
  readonly joined: streams.Joined;
  readonly stopping: Stopping;
  readonly check: Revalidate;
  /** The open feeds of this server, woken together when it stops. */
  readonly #live: Set<Feed>;
  readonly every: number;
  /** The next revalidation tick (`interval_at(now + every, every)`, `MissedTickBehavior::Delay`). */
  deadline: number;
  ready = false;
  stopped = false;
  ended = false;
  /** Wakes the select below when anything it waits on changes (one stored permit). */
  readonly signal = new Notify();
  woken: Pending<void> | null = null;
  received: Pending<string | null> | null = null;

  constructor(docsHub: Hub, joined: streams.Joined, stopping: Stopping, check: Revalidate, every: number) {
    this.joined = joined;
    this.stopping = stopping;
    this.check = check;
    this.every = every;
    this.deadline = performance.now() + every;
    this.#live = watchStop(docsHub);
    this.#live.add(this);
  }

  /** The feed and joined stream are dropped when the body ends or the client disconnects. */
  close(): void {
    this.ended = true;
    this.#live.delete(this);
    this.joined.drop();
    this.signal.notifyOne();
  }

  async next(): Promise<string | null> {
    if (!this.ready) {
      this.ready = true;
      return sseEvent("ready", "{}");
    }
    for (;;) {
      const step = await this.step();
      switch (step.kind) {
        case "Send":
          return step.event;
        case "End":
          return null;
        case "Check":
          if (!(await this.check.stillValid(this.joined.sub))) {
            return null;
          }
          break;
        case "Idle":
          break;
      }
    }
  }

  #tick(now: number): void {
    this.deadline = now > this.deadline + MISSED_SLACK ? now + this.every : this.deadline + this.every;
  }

  // A lagged stream drops what is queued and says `resync`; live frames follow from the next event on.
  async step(): Promise<Step> {
    let data: string | null;
    // `select! { biased; stopping, revalidate tick, woken, recv }`
    for (;;) {
      if (this.ended || this.stopped || this.stopping.stopped) {
        return { kind: "End" };
      }
      const now = performance.now();
      if (now >= this.deadline) {
        this.#tick(now);
        return { kind: "Check" };
      }
      if (this.woken?.done === true) {
        this.woken = null;
        data = null;
        break;
      }
      if (this.received?.done === true) {
        const value = this.received.value ?? null;
        this.received = null;
        if (value === null) {
          return { kind: "End" };
        }
        data = value;
        break;
      }
      const fire = () => this.signal.notifyOne();
      this.woken ??= new Pending(this.joined.sub.woken(), fire);
      this.received ??= new Pending(this.joined.rx.recv(), fire);
      const timer = setTimeout(fire, Math.max(0, this.deadline - now));
      await this.signal.notified();
      clearTimeout(timer);
    }
    if (this.joined.sub.takeLag()) {
      let drained = 0;
      // A frame a pending receive already took out still counts as queued: it goes with the rest.
      if (this.received?.done === true) {
        this.received = null;
        drained += 1;
      }
      for (; drained < streams.QUEUE; drained += 1) {
        if ((await this.joined.rx.recvNow()) === null) {
          break;
        }
      }
      return { kind: "Send", event: sseEvent("resync", "{}") };
    }
    return data === null ? { kind: "Idle" } : { kind: "Send", event: sseEvent("docs", data) };
  }
}

/**
 * axum's `Sse` body with `KeepAlive` emits one chunk per event. After `interval` with no event, it emits a keepalive
 * comment and resets the timer. The body is pulled on demand with a high-water mark of 0, as hyper polls only when it
 * can write. `stop` closes the feed and ends every timer and wait.
 */
export function sse(
  feed: { next(): Promise<string | null>; close(): void },
  interval: number,
  keepalive: string,
): { body: ReadableStream<Uint8Array>; stop: () => void } {
  const encoder = new TextEncoder();
  let deadline = performance.now() + interval;
  let inflight: Pending<string | null> | null = null;
  let finished = false;
  const signal = new Notify();
  const stop = () => {
    if (!finished) {
      finished = true;
      feed.close();
      signal.notifyOne();
    }
  };
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) {
        return;
      }
      inflight ??= new Pending(feed.next(), () => signal.notifyOne());
      for (;;) {
        if (inflight.done || finished || performance.now() >= deadline) {
          break;
        }
        const timer = setTimeout(() => signal.notifyOne(), Math.max(0, deadline - performance.now()));
        await signal.notified();
        clearTimeout(timer);
      }
      if (finished) {
        return;
      }
      // The inner stream is polled first: an event that is ready wins over a due keepalive.
      if (inflight.done) {
        const event = inflight.value ?? null;
        inflight = null;
        if (event === null) {
          stop();
          controller.close();
          return;
        }
        deadline = performance.now() + interval;
        controller.enqueue(encoder.encode(event));
        return;
      }
      deadline = performance.now() + interval;
      controller.enqueue(encoder.encode(keepalive));
    },
    cancel() {
      stop();
    },
  }, new CountQueuingStrategy({ highWaterMark: 0 }));
  return { body, stop };
}
