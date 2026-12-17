// The notify module's HTTP API (`/api/v1/notify/*`), typed, plus the shape of its event stream.

import { api } from "../api/client";

const ROOT = "/api/v1/notify";

export interface PersonRef {
  id: string;
  name: string;
  email: string;
}

/** One row of the inbox; `url` is an app path such as `/chat/channel/12/topic/Q1%20roadmap`. */
export interface InboxItem {
  id: string;
  kind: string;
  title: string;
  subtitle?: string | null;
  body: string;
  url: string;
  actor?: PersonRef | null;
  /** Extra fields, such as `request_id` for connection requests. */
  data?: Record<string, unknown> | null;
  created_at: string;
  read_at: string | null;
}

export interface Inbox {
  items: InboxItem[];
  next_cursor: string | null;
  unread_count: number;
}

export type ApnsEnvironment = "sandbox" | "production";

export interface NewDevice {
  platform: "ios";
  token: string;
  bundle_id: string;
  environment: ApnsEnvironment;
  name?: string;
}

export interface Device {
  id: string;
  platform: string;
  token?: string;
  bundle_id: string;
  environment: ApnsEnvironment;
  name?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface QuietHours {
  start: string;
  end: string;
  tz: string;
}

export interface Preferences {
  chat_direct: boolean;
  chat_mention: boolean;
  chat_followed: boolean;
  connections: boolean;
  docs: boolean;
  passwords: boolean;
  access: boolean;
  modules: boolean;
  /** New server releases and how updates ended; admins only. */
  server: boolean;
  quiet_hours?: QuietHours | null;
}

export type PreferenceKey = Exclude<keyof Preferences, "quiet_hours">;

export interface ApnsConfig {
  team_id: string;
  key_id: string;
  bundle_id: string;
  environment: ApnsEnvironment;
  configured: boolean;
}

export interface ApnsInput {
  team_id: string;
  key_id: string;
  bundle_id: string;
  environment: ApnsEnvironment;
  /** The .p8 key as PEM text; left out to keep the stored one. */
  key_p8?: string;
}

/** What happened to one device: `removed` means Apple called the token dead and the server dropped it. */
export type Delivery = "sent" | "removed" | "failed" | "not_configured";

export interface DeviceResult {
  device_id: string;
  name?: string | null;
  result: Delivery;
  /** Apple's HTTP status, when it answered. */
  status?: number | null;
  /** Apple's reason, such as `BadDeviceToken`. */
  reason?: string | null;
}

export interface TestResult {
  inbox_id: string;
  devices: DeviceResult[];
}

export type NotifyEvent =
  | { type: "notification"; item: InboxItem }
  | { type: "unread"; unread_count: number };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Reads one event-stream message: a whole inbox item, or `{unread_count}`. Anything else is ignored. */
export function parseEvent(data: unknown): NotifyEvent | null {
  if (!isObject(data)) return null;
  if (typeof data.id === "string" && typeof data.kind === "string" && typeof data.title === "string") {
    return { type: "notification", item: data as unknown as InboxItem };
  }
  if (typeof data.unread_count === "number") return { type: "unread", unread_count: data.unread_count };
  return null;
}

export interface NotifyClient {
  registerDevice(device: NewDevice): Promise<Device>;
  devices(): Promise<Device[]>;
  removeDevice(id: string): Promise<void>;
  inbox(query?: { unread?: boolean; cursor?: string | null }): Promise<Inbox>;
  markRead(input: { ids: string[] } | { all: true }): Promise<{ unread_count: number }>;
  events(onEvent: (event: NotifyEvent) => void): () => void;
  preferences(): Promise<Preferences>;
  savePreferences(preferences: Preferences): Promise<Preferences>;
  apns(): Promise<ApnsConfig>;
  saveApns(input: ApnsInput): Promise<ApnsConfig>;
  clearApns(): Promise<void>;
  test(): Promise<TestResult>;
}

export const notifyApi: NotifyClient = {
  registerDevice: (device) => api.post<Device>(`${ROOT}/devices`, device),
  devices: async () => (await api.get<{ items: Device[] }>(`${ROOT}/devices`)).items,
  removeDevice: async (id) => {
    await api.del(`${ROOT}/devices/${encodeURIComponent(id)}`);
  },
  inbox: (query = {}) =>
    api.get<Inbox>(`${ROOT}/inbox`, { unread: query.unread ? true : undefined, cursor: query.cursor ?? undefined }),
  markRead: (input) => api.post<{ unread_count: number }>(`${ROOT}/inbox/read`, input),
  events: (onEvent) =>
    api.events(`${ROOT}/events`, (data) => {
      const event = parseEvent(data);
      if (event) onEvent(event);
    }),
  preferences: () => api.get<Preferences>(`${ROOT}/preferences`),
  savePreferences: (preferences) => api.put<Preferences>(`${ROOT}/preferences`, preferences),
  apns: () => api.get<ApnsConfig>(`${ROOT}/apns`),
  saveApns: (input) => api.put<ApnsConfig>(`${ROOT}/apns`, input),
  clearApns: async () => {
    await api.del(`${ROOT}/apns`);
  },
  test: () => api.post<TestResult>(`${ROOT}/test`, {}),
};

/** The person photo path the Avatar loads with the session. */
export const photoPath = (id: string): string => `/api/v1/people/${encodeURIComponent(id)}/photo`;
