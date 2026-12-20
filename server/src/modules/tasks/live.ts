// Live updates for the app's open Tasks screens: `GET /api/v1/tasks/events` streams server-sent
// events that name what changed, so a screen loads it again. It is not an operation, since MCP
// and the CLI do not stream: the app opens it itself, signed in, with `tasks:read`.

import { type Actor, jsonText, logger } from "../../core/index.ts";
import { mayRead } from "./api.ts";

export const PATH = "/api/v1/tasks/events";
const BUFFER = 256;
/** The event a stream gets when it fell behind and missed changes: reload everything. */
const LAGGED = "lagged";
/** How long a stream stays quiet before it sends a keep-alive comment. */
const KEEP_ALIVE_MS = 15_000;
const KEEP_ALIVE = ":\n\n";

/** One change made through the `tasks.*` operations. */
export interface Change {
  /** `task.created`, `task.updated`, `task.deleted`, `comment.created`, `comment.updated`,
   * `comment.deleted`, `project.created`, `project.updated`, `project.deleted` or `label.created`. */
  kind: string;
  project_id: string | null;
  task_id: string | null;
  ref: string | null;
  /** The person who made it. */
  actor_id: string;
}

/** A server-sent event: its name and its data. */
export interface Event {
  event: string;
  data: string;
}

/** The changes channel: the last `BUFFER` changes, numbered, and who waits for the next one. */
class Channel {
  private readonly kept: Change[] = [];
  /** The number of the next change sent. */
  private tail = 0;
  private receivers = 0;
  private waiting: (() => void)[] = [];

  /** Keeps `change` for every receiver; refused when there is none. */
  send(change: Change): boolean {
    const heard = this.receivers > 0;
    if (heard) {
      this.kept.push(change);
      if (this.kept.length > BUFFER) this.kept.shift();
      this.tail += 1;
    }
    this.wake();
    return heard;
  }

  private wake(): void {
    const woken = this.waiting;
    this.waiting = [];
    for (const wake of woken) wake();
  }

  subscribe(): Receiver {
    this.receivers += 1;
    return new Receiver(this, this.tail);
  }

  /** @internal */
  drop(): void {
    this.receivers -= 1;
    this.wake();
  }

  /** @internal The change numbered `next`, how many were missed before it, or nothing yet. */
  take(next: number): { change: Change } | { missed: number } | null {
    const oldest = this.tail - this.kept.length;
    if (next < oldest) return { missed: oldest - next };
    if (next >= this.tail) return null;
    const change = this.kept[next - oldest];
    return change === undefined ? null : { change };
  }

  /** @internal */
  wait(): Promise<void> {
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}

/** One stream's place in the channel. */
class Receiver {
  private dropped = false;

  constructor(
    private readonly channel: Channel,
    private next: number,
  ) {}

  /** The next change, how many it missed when it fell behind, or nothing once dropped. */
  async recv(): Promise<{ change: Change } | { missed: number } | null> {
    for (;;) {
      if (this.dropped) return null;
      const found = this.channel.take(this.next);
      if (found !== null) {
        this.next = "missed" in found ? this.next + found.missed : this.next + 1;
        return found;
      }
      await this.channel.wait();
    }
  }

  drop(): void {
    if (this.dropped) return;
    this.dropped = true;
    this.channel.drop();
  }
}

const CHANGES = new Channel();
const log = logger("omz_tasks::live");

/** Hands `change` to every open stream. */
export function publish(change: Change): void {
  if (!CHANGES.send(change)) {
    log.debug("no Tasks screen is open", { kind: change.kind });
  }
}

function event(change: Change): Event {
  return { event: change.kind, data: jsonText(serialize(change)) };
}

/** `change` with its fields in their wire order. */
function serialize(change: Change): Change {
  return {
    kind: change.kind,
    project_id: change.project_id,
    task_id: change.task_id,
    ref: change.ref,
    actor_id: change.actor_id,
  };
}

/** An event as it goes on the wire: `event: <name>\ndata: <data>\n\n`, each data line its own field. */
export function frame(sent: Event): string {
  const data = sent.data.replace(/[\r\n]/g, (end) => `${end}data: `);
  return `event: ${sent.event}\ndata: ${data}\n\n`;
}

/** The changes published from now on, as events. It listens from the moment it is made. */
export class Changes implements AsyncIterableIterator<Event> {
  private readonly receiver = CHANGES.subscribe();

  async next(): Promise<IteratorResult<Event>> {
    const found = await this.receiver.recv();
    if (found === null) return { done: true, value: undefined };
    if ("missed" in found) return { done: false, value: { event: LAGGED, data: String(found.missed) } };
    return { done: false, value: event(found.change) };
  }

  async return(): Promise<IteratorResult<Event>> {
    this.close();
    return { done: true, value: undefined };
  }

  /** Stops listening. */
  close(): void {
    this.receiver.drop();
  }

  [Symbol.asyncIterator](): this {
    return this;
  }
}

/** The changes published from now on, as events. */
export function changes(): Changes {
  return new Changes();
}

/**
 * `GET /api/v1/tasks/events`: `task.*`, `comment.*`, `project.*` and `label.*` events.
 * Their data is a `Change`; a `lagged` event says the stream missed some.
 */
export async function events(actor: Actor, signal?: AbortSignal): Promise<Response> {
  mayRead(actor);
  return sse(changes(), signal);
}

/** A server-sent event stream of `source`, with a keep-alive comment after 15 quiet seconds. */
function sse(source: Changes, signal?: AbortSignal): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const stop = (): void => {
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    source.close();
  };
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // A client that went away stops listening even if the stream is never read again.
      if (signal !== undefined) {
        const gone = (): void => {
          stop();
          try {
            controller.close();
          } catch {
            // Already closed or cancelled.
          }
        };
        if (signal.aborted) gone();
        else signal.addEventListener("abort", gone, { once: true });
      }
      const send = (text: string): void => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          stop();
        }
      };
      const arm = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => {
          send(KEEP_ALIVE);
          arm();
        }, KEEP_ALIVE_MS);
      };
      arm();
      void (async () => {
        for (;;) {
          const next = await source.next();
          if (closed || next.done === true) break;
          send(frame(next.value));
          arm();
        }
      })();
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}
