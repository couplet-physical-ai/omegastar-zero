import type { ChatEvent } from "./reducer";
import { isBadQueue, register, type RegisterResponse, zulip } from "./zulip";

export type LinkStatus = "connecting" | "live" | "reconnecting";

export interface EventLoopHandlers {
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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Registers an event queue and long-polls it. A vanished queue (BAD_EVENT_QUEUE_ID) re-registers
 * and hands the fresh state to `onInit`; other failures back off and retry. Returns a stop function.
 */
export function startEventLoop(handlers: EventLoopHandlers): () => void {
  let stopped = false;
  let queueId: string | null = null;

  const run = async () => {
    let failures = 0;
    let lastId = -1;
    for (;;) {
      if (stopped) return;
      try {
        if (!queueId) {
          handlers.onStatus(failures ? "reconnecting" : "connecting");
          const data = await register();
          if (stopped) return;
          queueId = data.queue_id;
          lastId = data.last_event_id;
          handlers.onInit(data);
          handlers.onStatus("live");
        }
        const res = await zulip.get<{ events: ChatEvent[] }>("/events", { queue_id: queueId, last_event_id: lastId });
        if (stopped) return;
        failures = 0;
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
        handlers.onStatus("reconnecting", error instanceof Error ? error.message : String(error));
        await sleep(backoff(failures));
      }
    }
  };
  void run();

  return () => {
    stopped = true;
    if (queueId) void zulip.del("/events", { queue_id: queueId }).catch(() => undefined);
  };
}
