import type { Message } from "./zulip";

/** What the main pane shows. Channels are streams, threads are topics, DMs are keyed by the other people. */
export type View =
  | { kind: "channel"; streamId: number }
  | { kind: "topic"; streamId: number; topic: string }
  | { kind: "dm"; userIds: number[] }
  | { kind: "search"; query: string };

export interface NarrowTerm {
  operator: string;
  operand: string | number | number[];
  negated?: boolean;
}

export interface SearchLookup {
  channelId(name: string): number | undefined;
  userId(name: string): number | undefined;
}

/** How many messages one search asks for; a full page means there may be more. */
export const SEARCH_PAGE = 100;

/** The search header's count: "1 result", "12 results", "100+ results" when a full page came back. */
export function resultCount(count: number): string {
  if (count >= SEARCH_PAGE) return `${SEARCH_PAGE}+ results`;
  return count === 1 ? "1 result" : `${count} results`;
}

const unquote = (text: string) => text.replace(/^"|"$/g, "");

const HAS = new Set(["link", "image", "attachment", "reaction"]);
const IS = new Set(["starred", "mentioned", "unread", "followed", "resolved", "dm"]);

/** Turns a search box query into narrow terms: `in:` / `#` channel, `from:`, `topic:`, `has:`, `is:` and free text. */
export function parseSearch(query: string, lookup: SearchLookup): NarrowTerm[] {
  const terms: NarrowTerm[] = [];
  const words: string[] = [];
  for (const token of query.match(/(?:[a-z]+:)?"[^"]*"|\S+/gi) ?? []) {
    const match = /^([a-z]+):(.+)$/i.exec(token);
    if (token.startsWith("#") && token.length > 1) {
      const id = lookup.channelId(unquote(token.slice(1)));
      if (id !== undefined) {
        terms.push({ operator: "channel", operand: id });
        continue;
      }
    }
    if (match) {
      const key = (match[1] ?? "").toLowerCase();
      const value = unquote(match[2] ?? "");
      if (key === "in" || key === "channel" || key === "stream") {
        const id = lookup.channelId(value.replace(/^#/, ""));
        if (id !== undefined) {
          terms.push({ operator: "channel", operand: id });
          continue;
        }
      }
      if (key === "from") {
        const id = lookup.userId(value.replace(/^@/, ""));
        if (id !== undefined) {
          terms.push({ operator: "sender", operand: id });
          continue;
        }
      }
      if (key === "topic") {
        terms.push({ operator: "topic", operand: value });
        continue;
      }
      if (key === "has" && HAS.has(value.toLowerCase())) {
        terms.push({ operator: "has", operand: value.toLowerCase() });
        continue;
      }
      if (key === "is" && IS.has(value.toLowerCase())) {
        terms.push({ operator: "is", operand: value.toLowerCase() });
        continue;
      }
    }
    words.push(token);
  }
  const text = words.join(" ").trim();
  if (text) terms.push({ operator: "search", operand: text });
  return terms;
}

/** The narrow the chat server's `GET /messages` takes for a view. */
export function buildNarrow(view: View, lookup?: SearchLookup): NarrowTerm[] {
  switch (view.kind) {
    case "channel":
      return [{ operator: "channel", operand: view.streamId }];
    case "topic":
      return [
        { operator: "channel", operand: view.streamId },
        { operator: "topic", operand: view.topic },
      ];
    case "dm":
      return [{ operator: "dm", operand: [...view.userIds].toSorted((a, b) => a - b) }];
    case "search":
      return parseSearch(view.query, lookup ?? { channelId: () => undefined, userId: () => undefined });
  }
}

/** The other people in a direct message, sorted; a note to self is just the caller. */
export function dmPeers(message: Message, me: number): number[] {
  if (!Array.isArray(message.display_recipient)) return [];
  const ids = message.display_recipient.map((r) => r.id).filter((id) => id !== me);
  return (ids.length ? ids : [me]).toSorted((a, b) => a - b);
}

/** Stable cache key for a view's message list. */
export function viewKey(view: View): string {
  switch (view.kind) {
    case "channel":
      return `c:${view.streamId}`;
    case "topic":
      return `t:${view.streamId}:${view.topic.toLowerCase()}`;
    case "dm":
      return `d:${[...view.userIds].toSorted((a, b) => a - b).join(",")}`;
    case "search":
      return `s:${view.query}`;
  }
}

/** Whether a live message belongs in a view (search views refetch instead). */
export function messageInView(view: View, message: Message, me: number): boolean {
  switch (view.kind) {
    case "channel":
      return message.type === "stream" && message.stream_id === view.streamId;
    case "topic":
      return (
        message.type === "stream" &&
        message.stream_id === view.streamId &&
        message.subject.toLowerCase() === view.topic.toLowerCase()
      );
    case "dm":
      return message.type === "private" && dmPeers(message, me).join(",") === [...view.userIds].toSorted((a, b) => a - b).join(",");
    case "search":
      return false;
  }
}

/** The view a message lives in, for jumping from search results or notifications. */
export function viewOfMessage(message: Message, me: number): View {
  if (message.type === "stream" && message.stream_id !== undefined) {
    return { kind: "channel", streamId: message.stream_id };
  }
  return { kind: "dm", userIds: dmPeers(message, me) };
}

function decodeHashComponent(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\./g, "%"));
  } catch {
    return text;
  }
}

/** The view and thread a chat-server `#narrow/…` link points at. */
export function parseNarrowHash(href: string): { view: View; topic?: string } | null {
  const parts = href.replace(/^\/?#narrow\//, "").split("/");
  const streamAt = parts.findIndex((p) => p === "channel" || p === "stream");
  if (streamAt >= 0) {
    const streamId = Number.parseInt(parts[streamAt + 1] ?? "", 10);
    if (!Number.isFinite(streamId)) return null;
    const topicAt = parts.findIndex((p) => p === "topic" || p === "subject");
    const topicPart = topicAt >= 0 ? parts[topicAt + 1] : undefined;
    const view: View = { kind: "channel", streamId };
    return topicPart !== undefined ? { view, topic: decodeHashComponent(topicPart) } : { view };
  }
  const dmAt = parts.findIndex((p) => p === "dm" || p === "pm-with");
  if (dmAt >= 0) {
    const ids = (parts[dmAt + 1] ?? "")
      .split("-")[0]
      ?.split(",")
      .map((id) => Number.parseInt(id, 10))
      .filter((id) => Number.isFinite(id));
    if (!ids?.length) return null;
    return { view: { kind: "dm", userIds: ids.toSorted((a, b) => a - b) } };
  }
  return null;
}
