import type { ChatEvent } from "./reducer";
import { isBadQueue, isChatStarting, register, type RegisterResponse, zulip } from "./zulip";

export type LinkStatus = "connecting" | "live" | "reconnecting" | "starting";

export interface EventLoopHandlers {
  /** A registration starts: the previous queue, if any, is gone. */
  onRegistering?(): void;
  onInit(data: RegisterResponse): void;
  onEvents(events: ChatEvent[]): void;
  onStatus(status: LinkStatus, detail?: string): void;
}

/** Highest event id seen, or the previous one when a batch is empty. */
export function lastEventId(events: readonly Record<string, unknown>[], previous: number): number {
  let last = previous;
  for (const e of events) {
    const id = e.id;
    if (typeof id === "number" && id > last) last = id;
  }
  return last;
}

/** Retry delay after the n-th consecutive failure: 1 s, 2 s, 4 s … capped at 30 s. */
export function backoff(failures: number): number {
  return Math.min(30000, 1000 * 2 ** Math.max(0, failures - 1));
}

/** How often to look again while the server says chat is starting (its Retry-After). */
export const STARTING_RETRY_MS = 5000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Deletes the queue `id`; settles whether or not the server answered. */
function removeQueue(id: string): Promise<void> {
  return zulip.del("/events", { queue_id: id }).then(
    () => undefined,
    () => undefined,
  );
}

/**
 * Registers an event queue and long-polls it. A vanished queue (BAD_EVENT_QUEUE_ID) re-registers
 * and hands the fresh state to `onInit`; other failures back off and retry. Returns a stop function,
 * which deletes the queue (also one whose registration was still under way) and settles when that is done.
 */
export function startEventLoop(handlers: EventLoopHandlers): () => Promise<void> {
  let stopped = false;
  let queueId: string | null = null;
  let registering: Promise<void> | null = null;

  const run = async () => {
    let failures = 0;
    let starting = false;
    let lastId = -1;
    for (;;) {
      if (stopped) return;
      try {
        if (!queueId) {
          if (!starting) handlers.onStatus(failures ? "reconnecting" : "connecting");
          handlers.onRegistering?.();
          // A queue that arrives after stop() is deleted at once; otherwise it is the queue stop() deletes.
          const pending = register().then(async (data) => {
            if (stopped) {
              await removeQueue(data.queue_id);
              return null;
            }
            queueId = data.queue_id;
            return data;
          });
          registering = pending.then(
            () => undefined,
            () => undefined,
          );
          const data = await pending;
          if (data === null || stopped) return;
          lastId = data.last_event_id;
          handlers.onInit(data);
          handlers.onStatus("live");
        }
        const res = await zulip.get<{ events: ChatEvent[] }>("/events", { queue_id: queueId, last_event_id: lastId });
        if (stopped) return;
        failures = 0;
        starting = false;
        lastId = lastEventId(res.events, lastId);
        const real = res.events.filter((e) => e.type !== "heartbeat");
        if (real.length) handlers.onEvents(real);
        handlers.onStatus("live");
      } catch (error) {
        if (stopped) return;
        failures += 1;
        if (isBadQueue(error)) {
          queueId = null;
          continue;
        }
        starting = isChatStarting(error);
        if (starting) {
          handlers.onStatus("starting");
          await sleep(STARTING_RETRY_MS);
          continue;
        }
        handlers.onStatus("reconnecting", error instanceof Error ? error.message : String(error));
        await sleep(backoff(failures));
      }
    }
  };
  void run();

  return () => {
    stopped = true;
    if (queueId) return removeQueue(queueId);
    return registering ?? Promise.resolve();
  };
}
