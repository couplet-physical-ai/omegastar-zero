// An in-memory notify server with the same contract as the real one; tests drive the inbox,
// push glue and settings through it.

import { ApiError } from "../api/client";
import type {
  ApnsConfig,
  ApnsInput,
  Device,
  Inbox,
  InboxItem,
  NewDevice,
  NotifyClient,
  NotifyEvent,
  Preferences,
  TestResult,
} from "./api";

export const DEFAULT_PREFERENCES: Preferences = {
  chat_direct: true,
  chat_mention: true,
  chat_followed: true,
  connections: true,
  docs: true,
  passwords: true,
  access: true,
  modules: true,
  server: true,
  quiet_hours: null,
};

export interface MockNotify extends NotifyClient {
  /** Adds an item as the server's producers would, newest first, and tells the event listeners. */
  deliver(item: Omit<InboxItem, "read_at" | "created_at"> & { created_at?: string }): InboxItem;
  readonly deviceList: Device[];
  readonly items: InboxItem[];
  pageSize: number;
}

export function createMockNotify(): MockNotify {
  const items: InboxItem[] = [];
  const deviceList: Device[] = [];
  const listeners = new Set<(event: NotifyEvent) => void>();
  let preferences: Preferences = { ...DEFAULT_PREFERENCES };
  let apns: ApnsConfig = { team_id: "", key_id: "", bundle_id: "", environment: "sandbox", configured: false };
  let keyStored = false;
  let nextDevice = 1;
  const unread = () => items.filter((item) => !item.read_at).length;
  const emit = (event: NotifyEvent) => {
    for (const listener of listeners) listener(event);
  };
  const mock: MockNotify = {
    deviceList,
    items,
    pageSize: 50,
    deliver(input) {
      const item: InboxItem = { ...input, created_at: input.created_at ?? new Date().toISOString(), read_at: null };
      items.unshift(item);
      emit({ type: "notification", item });
      emit({ type: "unread", unread_count: unread() });
      return item;
    },
    async registerDevice(device: NewDevice) {
      const known = deviceList.find((entry) => entry.token === device.token);
      if (known) {
        Object.assign(known, device);
        return known;
      }
      const created: Device = { id: `dev-${nextDevice++}`, ...device };
      deviceList.push(created);
      return created;
    },
    async devices() {
      return [...deviceList];
    },
    async removeDevice(id) {
      const index = deviceList.findIndex((entry) => entry.id === id);
      if (index < 0) throw new ApiError(404, "not_found", "No such device");
      deviceList.splice(index, 1);
    },
    async inbox(query = {}): Promise<Inbox> {
      const shown = query.unread ? items.filter((item) => !item.read_at) : items;
      const start = query.cursor ? shown.findIndex((item) => item.id === query.cursor) + 1 : 0;
      const page = shown.slice(start, start + mock.pageSize);
      const last = page[page.length - 1];
      const more = start + mock.pageSize < shown.length;
      return { items: page.map((item) => ({ ...item })), next_cursor: more && last ? last.id : null, unread_count: unread() };
    },
    async markRead(input) {
      const now = new Date().toISOString();
      for (const item of items) {
        if (!item.read_at && ("all" in input || input.ids.includes(item.id))) item.read_at = now;
      }
      const count = unread();
      emit({ type: "unread", unread_count: count });
      return { unread_count: count };
    },
    events(onEvent) {
      listeners.add(onEvent);
      return () => listeners.delete(onEvent);
    },
    async preferences() {
      return { ...preferences };
    },
    async savePreferences(next) {
      preferences = { ...next };
      return { ...preferences };
    },
    async apns() {
      return { ...apns };
    },
    async saveApns(input: ApnsInput) {
      if (input.key_p8) keyStored = true;
      apns = { team_id: input.team_id, key_id: input.key_id, bundle_id: input.bundle_id, environment: input.environment, configured: keyStored };
      return { ...apns };
    },
    async clearApns() {
      keyStored = false;
      apns = { team_id: "", key_id: "", bundle_id: "", environment: "sandbox", configured: false };
    },
    async test(): Promise<TestResult> {
      const item = mock.deliver({ id: `test-${items.length + 1}`, kind: "test", title: "Test notification", body: "Notifications reach this device.", url: "/notifications" });
      return {
        inbox_id: item.id,
        devices: deviceList.map((device) => ({
          device_id: device.id,
          name: device.name ?? null,
          result: apns.configured ? ("sent" as const) : ("not_configured" as const),
          status: apns.configured ? 200 : null,
          reason: null,
        })),
      };
    },
  };
  return mock;
}
