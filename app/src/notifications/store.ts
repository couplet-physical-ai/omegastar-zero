// The inbox and the unread count, shared by the bell, the Notifications screen and the push glue.
// It loads the first page, then follows the server's event stream.

import { useSyncExternalStore } from "react";

import type { InboxItem, NotifyClient, NotifyEvent } from "./api";

export interface InboxState {
  items: InboxItem[];
  unread: number;
  nextCursor: string | null;
  loaded: boolean;
  loading: boolean;
  error: string | null;
}

const INITIAL: InboxState = { items: [], unread: 0, nextCursor: null, loaded: false, loading: false, error: null };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class NotifyStore {
  readonly client: NotifyClient;
  private state: InboxState = INITIAL;
  private readonly listeners = new Set<() => void>();
  private stopEvents: (() => void) | null = null;
  private readonly onUnread: (count: number) => void;

  constructor(client: NotifyClient, onUnread: (count: number) => void = () => undefined) {
    this.client = client;
    this.onUnread = onUnread;
  }

  readonly getState = (): InboxState => this.state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(patch: Partial<InboxState>): void {
    const before = this.state.unread;
    this.state = { ...this.state, ...patch };
    if (this.state.unread !== before) this.onUnread(this.state.unread);
    for (const listener of this.listeners) listener();
  }

  /** Loads the inbox and follows the event stream; a second call does nothing. */
  start(): void {
    if (this.stopEvents) return;
    this.stopEvents = this.client.events((event) => this.apply(event));
    void this.refresh();
  }

  stop(): void {
    this.stopEvents?.();
    this.stopEvents = null;
    this.state = INITIAL;
  }

  get running(): boolean {
    return this.stopEvents !== null;
  }

  async refresh(): Promise<void> {
    this.set({ loading: true });
    try {
      const inbox = await this.client.inbox();
      const before = this.state.unread;
      this.set({ items: inbox.items, unread: inbox.unread_count, nextCursor: inbox.next_cursor, loaded: true, loading: false, error: null });
      if (before === inbox.unread_count) this.onUnread(inbox.unread_count);
    } catch (error) {
      this.set({ loading: false, error: message(error) });
    }
  }

  async loadMore(): Promise<void> {
    const cursor = this.state.nextCursor;
    if (!cursor || this.state.loading) return;
    this.set({ loading: true });
    try {
      const page = await this.client.inbox({ cursor });
      const known = new Set(this.state.items.map((item) => item.id));
      const items = [...this.state.items, ...page.items.filter((item) => !known.has(item.id))];
      this.set({ items, nextCursor: page.next_cursor, unread: page.unread_count, loading: false, error: null });
    } catch (error) {
      this.set({ loading: false, error: message(error) });
    }
  }

  /** Applies one event-stream message. A new unread item counts at once; `unread` events then set the exact count. */
  apply(event: NotifyEvent): void {
    if (event.type === "unread") {
      this.set({ unread: event.unread_count });
      return;
    }
    if (this.state.items.some((item) => item.id === event.item.id)) return;
    this.set({ items: [event.item, ...this.state.items], unread: this.state.unread + (event.item.read_at ? 0 : 1) });
  }

  async markRead(ids: string[]): Promise<void> {
    const unread = ids.filter((id) => this.state.items.some((item) => item.id === id && !item.read_at));
    if (unread.length > 0) {
      const now = new Date().toISOString();
      this.set({
        items: this.state.items.map((item) => (unread.includes(item.id) ? { ...item, read_at: now } : item)),
        unread: Math.max(0, this.state.unread - unread.length),
      });
    }
    const answer = await this.client.markRead({ ids });
    this.set({ unread: answer.unread_count });
  }

  async markAllRead(): Promise<void> {
    const now = new Date().toISOString();
    this.set({ items: this.state.items.map((item) => (item.read_at ? item : { ...item, read_at: now })), unread: 0 });
    const answer = await this.client.markRead({ all: true });
    this.set({ unread: answer.unread_count });
  }
}

let shared: NotifyStore | null = null;

/** The app-wide store; `create` builds it on first use. */
export function sharedStore(create: () => NotifyStore): NotifyStore {
  shared ??= create();
  return shared;
}

/** Forgets the app-wide store, e.g. on sign-out. */
export function dropSharedStore(): void {
  shared?.stop();
  shared = null;
}

export function useInbox(store: NotifyStore): InboxState {
  return useSyncExternalStore(store.subscribe, store.getState);
}
