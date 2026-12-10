// What a push notification carries, where its link leads in the app, and how its action buttons
// (Reply, Mark as read, Approve, Deny) and taps are carried out.

import { api } from "../api/client";
import type { PendingAction } from "../mobile/native";

export const SCHEME = "omegastarzero:";

export type ChatTarget =
  | { type: "stream"; stream_id: number; topic: string }
  | { type: "private"; recipients: string[]; user_ids?: number[] };

/** The app's part of a push payload, next to `aps`. */
export interface OmzPayload {
  id?: string;
  kind?: string;
  url?: string;
  chat?: ChatTarget;
  data?: Record<string, unknown>;
}

export interface PushPayload {
  aps?: { badge?: number; category?: string; "thread-id"?: string; alert?: { title?: string; subtitle?: string; body?: string } };
  omz?: OmzPayload;
}

/** Reads a payload's JSON text; anything unreadable gives an empty payload. */
export function parsePayload(text: string): PushPayload {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null ? (value as PushPayload) : {};
  } catch {
    return {};
  }
}

/**
 * The app path behind a notification `url`, an `omegastarzero://` link or a full URL on this
 * server. Anything that leaves the app gives null.
 */
export function appPath(url: string | null | undefined, origin = globalThis.location?.origin ?? ""): string | null {
  if (!url) return null;
  let path: string;
  if (url.startsWith("/")) {
    if (url.startsWith("//")) return null;
    path = url;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    if (parsed.protocol === SCHEME) {
      path = `${parsed.host ? `/${parsed.host}` : ""}${parsed.pathname}${parsed.search}` || "/";
    } else if (parsed.origin === origin) {
      path = `${parsed.pathname}${parsed.search}`;
    } else {
      return null;
    }
  }
  return path.replace(/^\/chat\/stream\//, "/chat/channel/");
}

export function isChatTarget(value: unknown): value is ChatTarget {
  if (typeof value !== "object" || value === null) return false;
  const target = value as Record<string, unknown>;
  if (target.type === "stream") return typeof target.stream_id === "number" && typeof target.topic === "string";
  if (target.type === "private") return Array.isArray(target.recipients) && target.recipients.every((r) => typeof r === "string");
  return false;
}

/** Sends a chat message the way the Chat module does, through the daemon's chat proxy. */
export async function sendChat(target: ChatTarget, content: string): Promise<void> {
  if (target.type === "stream") {
    await api.post("/api/v1/chat/messages", { type: "stream", to: target.stream_id, topic: target.topic, content });
  } else {
    const to = target.user_ids && target.user_ids.length > 0 ? target.user_ids : target.recipients;
    await api.post("/api/v1/chat/messages", { type: "direct", to, content });
  }
}

export type Decision = "approve" | "deny";

/** Approves or denies a Connections access request. */
export async function decideRequest(requestId: string, decision: Decision): Promise<void> {
  await api.post(`/api/v1/connections/requests/${encodeURIComponent(requestId)}/${decision}`, {});
}

export interface ActionDeps {
  markRead(ids: string[]): Promise<unknown>;
  sendChat(target: ChatTarget, content: string): Promise<unknown>;
  decide(requestId: string, decision: Decision): Promise<unknown>;
  navigate(path: string): void;
}

export type Outcome =
  | { ok: true; did: "opened" | "replied" | "read" | "approved" | "denied" | "nothing" }
  | { ok: false; error: string };

const failure = (error: unknown): Outcome => ({ ok: false, error: error instanceof Error ? error.message : String(error) });

/**
 * The app path a notification opens. A connection request opens the Requests section of Connections.
 * Anything else opens its own link, or the inbox when the link leaves the app.
 */
export function openPath(kind: string | undefined, url: string | null | undefined, data: unknown): string {
  const requestId = (data as { request_id?: unknown } | null | undefined)?.request_id;
  if (kind === "connections.request" && typeof requestId === "string" && requestId) {
    return `/connections?section=approvals&request=${encodeURIComponent(requestId)}`;
  }
  return appPath(url) ?? "/notifications";
}

/** Carries out one tap or action button. Errors come back as an outcome, never thrown. */
export async function runAction(action: PendingAction, deps: ActionDeps): Promise<Outcome> {
  const omz = parsePayload(action.payload).omz ?? {};
  const ids = omz.id ? [omz.id] : [];
  const markRead = async () => {
    if (ids.length > 0) await deps.markRead(ids);
  };
  try {
    switch (action.action) {
      case "open": {
        deps.navigate(openPath(omz.kind, omz.url, omz.data));
        await markRead();
        return { ok: true, did: "opened" };
      }
      case "reply": {
        const text = action.text?.trim() ?? "";
        if (!isChatTarget(omz.chat)) return { ok: false, error: "This notification is not a chat message." };
        if (!text) return { ok: false, error: "The reply was empty." };
        await deps.sendChat(omz.chat, text);
        await markRead();
        return { ok: true, did: "replied" };
      }
      case "read":
        await markRead();
        return { ok: true, did: "read" };
      case "approve":
      case "deny": {
        const requestId = omz.data?.request_id;
        if (typeof requestId !== "string" && typeof requestId !== "number") return { ok: false, error: "The notification names no request." };
        await deps.decide(String(requestId), action.action);
        await markRead();
        return { ok: true, did: action.action === "approve" ? "approved" : "denied" };
      }
      default:
        return { ok: true, did: "nothing" };
    }
  } catch (error) {
    return failure(error);
  }
}
