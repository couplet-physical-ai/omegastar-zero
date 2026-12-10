import { describe, expect, it } from "vitest";

import type { InboxItem } from "./api";
import { createMockNotify } from "./mock";
import { NotifyStore } from "./store";

const item = (id: string, extra: Partial<InboxItem> = {}) => ({ id, kind: "chat.direct", title: `Title ${id}`, body: "", url: "/chat", ...extra });

function setup() {
  const server = createMockNotify();
  const badges: number[] = [];
  const store = new NotifyStore(server, (count) => badges.push(count));
  return { server, store, badges };
}

describe("NotifyStore", () => {
  it("loads the inbox and sets the badge even when the count did not change", async () => {
    const { server, store, badges } = setup();
    await store.refresh();
    expect(store.getState()).toMatchObject({ items: [], unread: 0, loaded: true, loading: false, error: null });
    expect(badges).toEqual([0]);
    server.deliver(item("a"));
    await store.refresh();
    expect(store.getState().items.map((row) => row.id)).toEqual(["a"]);
    expect(badges).toEqual([0, 1]);
  });

  it("follows events: new items count at once, unread events set the count", async () => {
    const { server, store, badges } = setup();
    store.start();
    await Promise.resolve();
    server.deliver(item("a"));
    expect(store.getState().items.map((row) => row.id)).toEqual(["a"]);
    expect(store.getState().unread).toBe(1);
    store.apply({ type: "notification", item: { ...item("a"), created_at: "", read_at: null } });
    expect(store.getState().items).toHaveLength(1);
    store.apply({ type: "notification", item: { ...item("b"), created_at: "", read_at: "2026-12-10T00:00:00Z" } });
    expect(store.getState().unread).toBe(1);
    expect(badges.at(-1)).toBe(1);
    store.stop();
    expect(store.running).toBe(false);
    server.deliver(item("c"));
    expect(store.getState().items).toEqual([]);
  });

  it("starts once", () => {
    const { server, store } = setup();
    let subscribed = 0;
    const events = server.events.bind(server);
    server.events = (listener) => {
      subscribed += 1;
      return events(listener);
    };
    store.start();
    store.start();
    expect(subscribed).toBe(1);
    expect(store.running).toBe(true);
  });

  it("marks read optimistically, then takes the server's count", async () => {
    const { server, store } = setup();
    server.deliver(item("a"));
    server.deliver(item("b"));
    await store.refresh();
    await store.markRead(["a", "missing"]);
    expect(store.getState().items.find((row) => row.id === "a")?.read_at).toBeTruthy();
    expect(store.getState().unread).toBe(1);
    expect(server.items.find((row) => row.id === "a")?.read_at).toBeTruthy();
    await store.markRead(["a"]);
    expect(store.getState().unread).toBe(1);
    await store.markAllRead();
    expect(store.getState().unread).toBe(0);
    expect(store.getState().items.every((row) => row.read_at)).toBe(true);
  });

  it("pages with the cursor without duplicates", async () => {
    const { server, store } = setup();
    server.pageSize = 2;
    for (const id of ["a", "b", "c"]) server.deliver(item(id));
    await store.refresh();
    expect(store.getState().items.map((row) => row.id)).toEqual(["c", "b"]);
    expect(store.getState().nextCursor).toBe("b");
    await store.loadMore();
    expect(store.getState().items.map((row) => row.id)).toEqual(["c", "b", "a"]);
    expect(store.getState().nextCursor).toBeNull();
    await store.loadMore();
    expect(store.getState().items).toHaveLength(3);
  });

  it("keeps what it has when a load fails", async () => {
    const { server, store } = setup();
    server.deliver(item("a"));
    await store.refresh();
    server.inbox = async () => {
      throw new Error("offline");
    };
    await store.refresh();
    expect(store.getState()).toMatchObject({ error: "offline", loading: false });
    expect(store.getState().items).toHaveLength(1);
    store.getState().nextCursor = "x";
    await store.loadMore();
    expect(store.getState().error).toBe("offline");
  });

  it("tells subscribers about changes until they leave", async () => {
    const { store } = setup();
    let calls = 0;
    const leave = store.subscribe(() => {
      calls += 1;
    });
    await store.refresh();
    const seen = calls;
    expect(seen).toBeGreaterThan(0);
    leave();
    await store.refresh();
    expect(calls).toBe(seen);
  });
});
