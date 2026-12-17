import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";

import { api } from "../../api/client";
import { haptic } from "../../mobile/native";
import { type LinkStatus, startEventLoop } from "./events";
import { buildNarrow, type SearchLookup, type View, viewKey } from "./narrow";
import { type Action, type ChatState, initialState, reducer } from "./reducer";
import { type RewriteOptions } from "./sanitize";
import { type ArchivedChannel, type Message, type Presence, type Stream, type Subscription, zulip } from "./zulip";

const PAGE = 100;

export interface ChatApi {
  state: ChatState;
  status: LinkStatus;
  statusDetail: string;
  /** Bumps on every fresh registration, so views refetch. */
  epoch: number;
  rewrite: RewriteOptions;
  lookup: SearchLookup;
  loadView(view: View): Promise<void>;
  loadOlder(view: View): Promise<void>;
  send(target: SendTarget, content: string): Promise<void>;
  edit(id: number, content: string): Promise<void>;
  remove(id: number): Promise<void>;
  rawContent(id: number): Promise<string>;
  toggleReaction(message: Message, emojiName: string): Promise<void>;
  markRead(ids: number[]): Promise<void>;
  setMuted(streamId: number, muted: boolean): Promise<void>;
  join(name: string): Promise<void>;
  leave(name: string): Promise<void>;
  /** Archives a channel for everyone (`chat.channel_archive`, chat admins). */
  archive(streamId: number): Promise<void>;
  /** Archived channels (`chat.channels_archived`, chat admins). */
  archivedChannels(): Promise<ArchivedChannel[]>;
  /** Brings an archived channel back (`chat.channel_unarchive`, chat admins). */
  unarchive(streamId: number): Promise<void>;
  /** Reloads the channels and your subscriptions, as after a channel comes back. */
  reloadChannels(): Promise<void>;
  loadStreams(): Promise<void>;
  typing(target: SendTarget, op: "start" | "stop"): void;
  upload(file: File): Promise<string>;
  setStatus(text: string, emojiName: string): Promise<void>;
  dispatch(action: Action): void;
}

export type SendTarget = { kind: "channel"; streamId: number; topic: string } | { kind: "dm"; userIds: number[] };

export const ChatContext = createContext<ChatApi | null>(null);

export function useChatApi(): ChatApi {
  const value = useContext(ChatContext);
  if (!value) throw new Error("useChatApi outside ChatContext");
  return value;
}

function typingParams(target: SendTarget, op: string) {
  return target.kind === "channel"
    ? { type: "stream", stream_id: target.streamId, topic: target.topic, op }
    : { type: "direct", to: target.userIds, op };
}

export function useChatStore(): ChatApi {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [status, setLinkStatus] = useState<LinkStatus>("connecting");
  const [statusDetail, setDetail] = useState("");
  const [epoch, setEpoch] = useState(0);
  const stateRef = useRef(state);
  useLayoutEffect(() => {
    stateRef.current = state;
  });
  const loading = useRef(new Set<string>());
  const lastTyping = useRef(new Map<string, number>());

  useEffect(() => {
    const stop = startEventLoop({
      onInit: (data) => {
        dispatch({ type: "init", data });
        setEpoch((e) => e + 1);
      },
      onEvents: (events) => dispatch({ type: "events", events, now: Date.now() }),
      onStatus: (s, detail) => {
        setLinkStatus(s);
        setDetail(detail ?? "");
      },
    });
    const typingTimer = setInterval(() => dispatch({ type: "typingExpire", now: Date.now() }), 3000);
    const beat = () =>
      zulip
        .post<{ presences?: Record<string, Presence>; server_timestamp?: number }>("/users/me/presence", {
          status: document.hasFocus() ? "active" : "idle",
          slim_presence: true,
        })
        .then((res) => {
          if (res.presences) dispatch({ type: "presences", presences: res.presences, serverNow: res.server_timestamp ?? Date.now() / 1000 });
        })
        .catch(() => undefined);
    void beat();
    const presenceTimer = setInterval(beat, 60000);
    return () => {
      stop();
      clearInterval(typingTimer);
      clearInterval(presenceTimer);
    };
  }, []);

  const actions = useMemo<Omit<ChatApi, "state" | "status" | "statusDetail" | "epoch">>(() => {
    const lookup: SearchLookup = {
      channelId: (name) => {
        const n = name.toLowerCase();
        return Object.values(stateRef.current.streams).find((s) => s.name.toLowerCase() === n)?.stream_id;
      },
      userId: (name) => {
        const n = name.toLowerCase();
        const users = Object.values(stateRef.current.users);
        return (
          users.find((u) => u.full_name.toLowerCase() === n)?.user_id ??
          users.find((u) => u.full_name.toLowerCase().startsWith(n))?.user_id
        );
      },
    };

    const fetchPage = async (view: View, anchor: string | number, before: number, after: number) => {
      return zulip.get<{ messages: Message[]; found_oldest: boolean; found_newest: boolean }>("/messages", {
        anchor: String(anchor),
        num_before: before,
        num_after: after,
        include_anchor: typeof anchor === "string",
        narrow: buildNarrow(view, lookup),
        apply_markdown: true,
        client_gravatar: false,
      });
    };

    return {
      lookup,
      rewrite: {},
      dispatch,
      async loadView(view) {
        const key = viewKey(view);
        if (loading.current.has(key)) return;
        loading.current.add(key);
        try {
          const res = await fetchPage(view, "newest", PAGE, 0);
          dispatch({
            type: "loaded",
            key,
            messages: res.messages,
            direction: "replace",
            foundOldest: res.found_oldest,
            foundNewest: true,
          });
        } finally {
          loading.current.delete(key);
        }
      },
      async loadOlder(view) {
        const key = viewKey(view);
        const list = stateRef.current.lists[key];
        const oldest = list?.ids[0];
        if (!list || list.foundOldest || oldest === undefined || loading.current.has(key)) return;
        loading.current.add(key);
        try {
          const res = await fetchPage(view, oldest, PAGE, 0);
          dispatch({ type: "loaded", key, messages: res.messages, direction: "older", foundOldest: res.found_oldest, foundNewest: true });
        } finally {
          loading.current.delete(key);
        }
      },
      async send(target, content) {
        if (target.kind === "channel") {
          await zulip.post("/messages", { type: "stream", to: target.streamId, topic: target.topic, content });
        } else {
          await zulip.post("/messages", { type: "direct", to: target.userIds, content });
        }
        lastTyping.current.delete(JSON.stringify(target));
        haptic("light");
      },
      async edit(id, content) {
        await zulip.patch(`/messages/${id}`, { content });
      },
      async remove(id) {
        await zulip.del(`/messages/${id}`);
      },
      async rawContent(id) {
        const res = await zulip.get<{ message: { content: string } }>(`/messages/${id}`, { apply_markdown: false });
        return res.message.content;
      },
      async toggleReaction(message, emojiName) {
        const me = stateRef.current.me;
        const mine = message.reactions.find((r) => r.user_id === me && r.emoji_name === emojiName);
        const realm = stateRef.current.realmEmoji[emojiName];
        const params = mine
          ? { emoji_name: emojiName, emoji_code: mine.emoji_code, reaction_type: mine.reaction_type }
          : realm
            ? { emoji_name: emojiName, reaction_type: "realm_emoji" }
            : { emoji_name: emojiName };
        if (mine) await zulip.del(`/messages/${message.id}/reactions`, params);
        else await zulip.post(`/messages/${message.id}/reactions`, params);
      },
      async markRead(ids) {
        if (ids.length) await zulip.post("/messages/flags", { messages: ids, op: "add", flag: "read" });
      },
      async setMuted(streamId, muted) {
        await zulip.post("/users/me/subscriptions/properties", {
          subscription_data: [{ stream_id: streamId, property: "is_muted", value: muted }],
        });
      },
      async join(name) {
        await zulip.post("/users/me/subscriptions", { subscriptions: [{ name }] });
      },
      async leave(name) {
        await zulip.del("/users/me/subscriptions", { subscriptions: [name] });
      },
      async archive(streamId) {
        await api.del(`/api/v1/chat-channels/${streamId}`);
      },
      async loadStreams() {
        const res = await zulip.get<{ streams: Stream[] }>("/streams", { include_public: true, include_subscribed: true });
        dispatch({ type: "streams", streams: res.streams });
      },
      archivedChannels() {
        return api.get<ArchivedChannel[]>("/api/v1/chat-channels/archived");
      },
      async unarchive(streamId) {
        await api.post(`/api/v1/chat-channels/${streamId}/unarchive`);
      },
      async reloadChannels() {
        const [streams, subs] = await Promise.all([
          zulip.get<{ streams: Stream[] }>("/streams", { include_public: true, include_subscribed: true }),
          zulip.get<{ subscriptions: Subscription[] }>("/users/me/subscriptions"),
        ]);
        dispatch({ type: "streams", streams: streams.streams });
        dispatch({ type: "subscriptions", subscriptions: subs.subscriptions });
      },
      typing(target, op) {
        const key = JSON.stringify(target);
        const now = Date.now();
        const last = lastTyping.current.get(key);
        if (op === "start" && last !== undefined && now - last < 10000) return;
        if (op === "stop" && last === undefined) return;
        if (op === "start") lastTyping.current.set(key, now);
        else lastTyping.current.delete(key);
        void zulip.post("/typing", typingParams(target, op)).catch(() => undefined);
      },
      async upload(file) {
        const res = await zulip.upload<{ url?: string; uri?: string }>("/user_uploads", file);
        return res.url ?? res.uri ?? "";
      },
      async setStatus(text, emojiName) {
        await zulip.post("/users/me/status", { status_text: text, emoji_name: emojiName });
      },
    };
  }, []);

  return useMemo<ChatApi>(() => ({ ...actions, state, status, statusDetail, epoch }), [actions, state, status, statusDetail, epoch]);
}
