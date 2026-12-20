// The APNs JSON body of one notification.
//
// Rust builds a `serde_json::Value` with `BTreeMap` objects, which sort keys.
// This result uses `sortKeys`; `apns.ts` serializes it with `serdeJson`, which sorts again.
// The output matches v0.2.5 bytes, including index-like keys.

import { sortKeys } from "../../core/index.ts";
import { type ChatTarget, isJsonObject, type Notification, kindCategory } from "./model.ts";

/** Longest banner body in characters; APNs refuses payloads over 4 KB. */
const BODY_LIMIT = 400;

/** The APNs payload for inbox item `id`, in the shape the app parses: Apple's `aps` plus our `omz`. */
export function apnsPayload(
  id: string,
  notification: Notification,
  badge: number,
): { aps: Record<string, unknown>; omz: Record<string, unknown> } {
  const alert: Record<string, unknown> = {};
  alert.title = notification.title;
  if (notification.subtitle !== null && notification.subtitle !== undefined && notification.subtitle !== "") {
    alert.subtitle = notification.subtitle;
  }
  alert.body = truncate(notification.body, BODY_LIMIT);
  const category = notification.category ?? kindCategory(notification.kind);
  const aps: Record<string, unknown> = {};
  aps.alert = alert;
  aps.sound = "default";
  aps.badge = badge;
  if (notification.thread !== null && notification.thread !== undefined) {
    aps["thread-id"] = notification.thread;
  }
  aps.category = category;
  aps["mutable-content"] = 1;
  const omz: Record<string, unknown> = {};
  omz.id = id;
  omz.kind = notification.kind;
  omz.url = notification.url;
  if (notification.chat !== null && notification.chat !== undefined) {
    omz.chat = chatJson(notification.chat);
  }
  const data = notification.data;
  if (isJsonObject(data) && Object.keys(data).length > 0) {
    omz.data = data;
  }
  // `json!({"aps": aps, "omz": omz})`: a `Value`, keys sorted.
  return sortKeys({ aps, omz });
}

/** `json!(chat)`: the serde form of `ChatTarget`, internally tagged by `type`. */
function chatJson(chat: ChatTarget): Record<string, unknown> {
  if (chat.type === "stream") {
    return { type: "stream", stream_id: chat.stream_id, topic: chat.topic };
  }
  return { type: "private", recipients: chat.recipients, user_ids: chat.user_ids };
}

/** `text` cut to `limit` characters, ending in an ellipsis when cut. */
export function truncate(text: string, limit: number): string {
  let count = 0;
  let end = 0;
  for (const char of text) {
    if (count === limit) {
      return `${text.slice(0, end).trimEnd()}…`;
    }
    count += 1;
    end += char.length;
  }
  return text;
}

