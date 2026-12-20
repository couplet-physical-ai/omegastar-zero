import { ApiError, api } from "../../api/client";

/** Every chat call goes through the daemon's 1:1 proxy of the chat server's REST API. */
export const CHAT_API = "/api/v1/chat";

export type Params = Record<string, unknown>;

/** Query values follow the chat server's convention: strings as-is, everything else as JSON. */
export function encodeParams(params: Params): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    out[key] = typeof value === "string" ? value : JSON.stringify(value);
  }
  return out;
}

/** The chat server's own error text, pulled out of a proxied `{"result":"error","msg":…}` body. */
/** Whether the server says Zulip, or the sign-in service in front of it, is still starting, as right after a reboot. */
export function isChatStarting(error: unknown): boolean {
  return error instanceof ApiError && (error.code === "chat_starting" || error.code === "service_starting");
}

export const CHAT_STARTING = "Chat is starting… try again in a few seconds.";

export function chatErrorMessage(error: unknown): string {
  if (isChatStarting(error)) return CHAT_STARTING;
  if (error instanceof ApiError) {
    try {
      const body = JSON.parse(error.message) as { msg?: unknown; code?: unknown };
      if (typeof body.msg === "string" && body.msg) return body.msg;
    } catch {
      return error.message;
    }
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * A failed chat call as a form shows it.
 * Through the proxy, the chat server answers `{"result":"error","msg","code","var_name"}`.
 * That becomes the error's message, its code and, when it names a parameter, that field.
 */
export function chatFailure(error: unknown): unknown {
  if (!(error instanceof ApiError) || isChatStarting(error)) return error;
  let body: unknown;
  try {
    body = JSON.parse(error.message);
  } catch {
    return error;
  }
  if (!body || typeof body !== "object") return error;
  const { msg, code, var_name: name } = body as { msg?: unknown; code?: unknown; var_name?: unknown };
  if (typeof msg !== "string" || !msg) return error;
  const fields = typeof name === "string" && name ? { [name]: msg } : {};
  return new ApiError(error.status, typeof code === "string" ? code.toLowerCase() : error.code, msg, "", fields);
}

/** Whether a failed events poll means the queue is gone and the client must register again. */
export function isBadQueue(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return error.message.includes("BAD_EVENT_QUEUE_ID") || error.code === "BAD_EVENT_QUEUE_ID";
}

export const zulip = {
  get: <T>(path: string, params: Params = {}) => api.get<T>(`${CHAT_API}${path}`, encodeParams(params)),
  post: <T>(path: string, params: Params = {}) => api.post<T>(`${CHAT_API}${path}`, params),
  patch: <T>(path: string, params: Params = {}) => api.patch<T>(`${CHAT_API}${path}`, params),
  del: <T>(path: string, params: Params = {}) => {
    const query = new URLSearchParams(encodeParams(params)).toString();
    return api.del<T>(`${CHAT_API}${path}${query ? `?${query}` : ""}`);
  },
  upload: <T>(path: string, file: Blob) => api.upload<T>(`${CHAT_API}${path}`, file),
};

export interface Reaction {
  emoji_name: string;
  emoji_code: string;
  reaction_type: string;
  user_id: number;
}

export interface DisplayRecipient {
  id: number;
  full_name: string;
  email: string;
}

export interface Message {
  id: number;
  sender_id: number;
  sender_full_name: string;
  avatar_url?: string | null;
  content: string;
  timestamp: number;
  type: "stream" | "private";
  stream_id?: number;
  subject: string;
  display_recipient: string | DisplayRecipient[];
  reactions: Reaction[];
  flags: string[];
  last_edit_timestamp?: number;
  /** Search results carry the body with matches wrapped in `span.highlight`. */
  match_content?: string;
}

export interface Subscription {
  stream_id: number;
  name: string;
  description: string;
  rendered_description?: string;
  is_muted: boolean;
  invite_only: boolean;
  color?: string;
  subscriber_count?: number;
  pin_to_top?: boolean;
}

/** A channel `chat.channels_archived` lists. */
export interface ArchivedChannel {
  stream_id: number;
  name: string;
  description: string;
  invite_only: boolean;
}

export interface Stream {
  stream_id: number;
  name: string;
  description: string;
  rendered_description?: string;
  invite_only: boolean;
  subscriber_count?: number;
}

export interface User {
  user_id: number;
  full_name: string;
  email: string;
  delivery_email?: string | null;
  avatar_url?: string | null;
  is_bot: boolean;
  is_active?: boolean;
  role?: number;
  timezone?: string;
  is_admin?: boolean;
}

export interface UnreadMsgs {
  pms: { other_user_id?: number; sender_id?: number; unread_message_ids: number[] }[];
  streams: { stream_id: number; topic: string; unread_message_ids: number[] }[];
  huddles: { user_ids_string: string; unread_message_ids: number[] }[];
  mentions: number[];
}

export interface Presence {
  active_timestamp?: number;
  idle_timestamp?: number;
}

export interface UserStatus {
  status_text?: string;
  emoji_name?: string;
  emoji_code?: string;
  reaction_type?: string;
  away?: boolean;
}

export interface RegisterResponse {
  queue_id: string;
  last_event_id: number;
  user_id: number;
  full_name: string;
  realm_users: User[];
  cross_realm_bots?: User[];
  subscriptions: Subscription[];
  unread_msgs: UnreadMsgs;
  presences: Record<string, Presence>;
  user_status: Record<string, UserStatus>;
  server_timestamp: number;
  realm_emoji?: Record<string, { id: string; name: string; source_url: string; deactivated?: boolean }>;
  /** From the `realm` fetch type: false when nobody may edit message content. */
  realm_allow_message_editing?: boolean;
  /** From the `realm` fetch type: seconds after sending that a message may still be edited; null means no limit. */
  realm_message_content_edit_limit_seconds?: number | null;
}

export const EVENT_TYPES = [
  "message",
  "update_message",
  "delete_message",
  "reaction",
  "update_message_flags",
  "subscription",
  "stream",
  "typing",
  "presence",
  "realm_user",
  "user_status",
  "realm_emoji",
  "realm",
];

export const FETCH_EVENT_TYPES = [
  "message",
  "recent_private_conversations",
  "update_message_flags",
  "subscription",
  "realm_user",
  "presence",
  "user_status",
  "realm_emoji",
  "realm",
];

export function register(): Promise<RegisterResponse> {
  return zulip.post<RegisterResponse>("/register", {
    event_types: EVENT_TYPES,
    fetch_event_types: FETCH_EVENT_TYPES,
    apply_markdown: true,
    client_gravatar: false,
    slim_presence: true,
    include_subscribers: false,
  });
}
