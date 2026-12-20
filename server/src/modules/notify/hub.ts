// An in-process broadcast channel per person.

import type { InboxItem } from "./model.ts";

/** How many events a slow stream may fall behind before it skips the oldest (tokio broadcast capacity). */
const BUFFER = 64;

/** What the live stream tells a person's open apps. */
export type Live = { type: "notification"; item: InboxItem } | { type: "unread"; count: number };

/** `Live::Notification(..)` and `Live::Unread(..)`, spelled as in the Rust code. */
export const Live = {
  Notification: (item: InboxItem): Live => ({ type: "notification", item }),
  Unread: (count: number): Live => ({ type: "unread", count }),
} as const;

/** The sending half of one person's channel: the set of open receivers. */
export class Sender {
  readonly receivers = new Set<Receiver>();

  /** Hands `event` to every receiver; false when nobody listens (tokio's `send` error). */
  send(event: Live): boolean {
    if (this.receivers.size === 0) {
      return false;
    }
    for (const receiver of this.receivers) {
      receiver.push(event);
    }
    return true;
  }
}

/** One open stream of a person's events. `close()` is dropping the receiver. */
export class Receiver {
  private readonly queue: Live[] = [];
  private waiter: ((event: Live | null) => void) | null = null;
  private closed = false;

  constructor(private readonly sender: Sender) {
    sender.receivers.add(this);
  }

  /** @internal Called by the sender. A receiver more than `BUFFER` behind loses the oldest events. */
  push(event: Live): void {
    if (this.waiter) {
      const wake = this.waiter;
      this.waiter = null;
      wake(event);
      return;
    }
    this.queue.push(event);
    if (this.queue.length > BUFFER) {
      this.queue.shift();
    }
  }

  /** The next event, waiting for one; `null` once the receiver is closed. */
  recv(): Promise<Live | null> {
    const next = this.queue.shift();
    if (next !== undefined) {
      return Promise.resolve(next);
    }
    if (this.closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  /** The next event if one is waiting, else `undefined` (tokio's `try_recv` error). */
  tryRecv(): Live | undefined {
    return this.queue.shift();
  }

  /** Stops receiving; the person's channel stays until the next publish finds nobody listening. */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.sender.receivers.delete(this);
    this.queue.length = 0;
    if (this.waiter) {
      const wake = this.waiter;
      this.waiter = null;
      wake(null);
    }
  }
}

const CHANNELS = new Map<string, Sender>();

/** The channel map, for tests. */
export function channels(): Map<string, Sender> {
  return CHANNELS;
}

/** Starts receiving what is published for `person` from now on. */
export function subscribe(person: string): Receiver {
  let sender = CHANNELS.get(person);
  if (!sender) {
    sender = new Sender();
    CHANNELS.set(person, sender);
  }
  return new Receiver(sender);
}

/** Hands `event` to every open stream of `person`; forgets the channel once nobody listens. */
export function publish(person: string, event: Live): void {
  const sender = CHANNELS.get(person);
  const unheard = sender !== undefined && !sender.send(event);
  if (unheard) {
    CHANNELS.delete(person);
  }
}
