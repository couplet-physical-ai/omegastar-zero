// The signed-in person's chat state and Zulip event queue live outside the Chat page.
// Leaving Chat and coming back within KEEP_MS needs no new registration, since the queue keeps polling meanwhile;
// after that it is deleted.
// Sign-out ends it at once (lifetime.ts).
import { api } from "../../api/client";
import { haptic } from "../../mobile/native";
import { type LinkStatus, startEventLoop } from "./events";
import { chatSessionEnded, chatSessionStarted } from "./lifetime";
import { buildNarrow, type SearchLookup, type View, viewKey } from "./narrow";
import { type Action, type ChatState, initialState, reducer } from "./reducer";
import { type RewriteOptions } from "./sanitize";
import { type ArchivedChannel, type Message, type Presence, type Stream, type Subscription, zulip } from "./zulip";

const PAGE = 100;

/** How long the event queue keeps polling after the Chat page closes. */
export const KEEP_MS = 5 * 60_000;

export interface ChatSnapshot {
  state: ChatState;
  status: LinkStatus;
  statusDetail: string;
  /** Bumps on every fresh registration, so views refetch. */
  epoch: number;
}

export interface ChatApi extends ChatSnapshot {
  rewrite: RewriteOptions;
  lookup: SearchLookup;
  loadView(view: View): Promise<void>;
  /**
   * Whether the newest page of `view` was asked for while the event queue of `epoch` was live. Events since then
   * reached the state, so that registration needs no second fetch.
   */
  fresh(view: View, epoch: number): boolean;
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

export type ChatActions = Omit<ChatApi, keyof ChatSnapshot>;

export type SendTarget = { kind: "channel"; streamId: number; topic: string } | { kind: "dm"; userIds: number[] };

function typingParams(target: SendTarget, op: string) {
  return target.kind === "channel"
    ? { type: "stream", stream_id: target.streamId, topic: target.topic, op }
    : { type: "direct", to: target.userIds, op };
}

/** A load that is not the newest page (`loadOlder`): never counts as fresh. */
const OLDER = -1;

export class ChatSession {
  /** The path of the conversation the Chat page last showed, so a return to a bare /chat opens it again. */
  lastPath: string | null = null;

  readonly actions: ChatActions;
  closed = false;
  #snapshot: ChatSnapshot = { state: initialState, status: "connecting", statusDetail: "", epoch: 0 };
  readonly #listeners = new Set<() => void>();
  #stopLoop: (() => Promise<void>) | null = null;
  #pages = 0;
  #idle: ReturnType<typeof setTimeout> | null = null;
  #stopPageTimers: (() => void) | null = null;
  /** The epoch whose queue is live; null while a registration is under way. */
  #live: number | null = null;
  readonly #loading = new Map<string, { live: number | null; done: Promise<void> }>();
  /** The live epoch each view's newest page was last asked for in. */
  readonly #fresh = new Map<string, number>();
  readonly #lastTyping = new Map<string, number>();

  constructor(readonly owner: string) {
    this.actions = this.#makeActions();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  getSnapshot = (): ChatSnapshot => this.#snapshot;

  dispatch = (action: Action): void => this.#set({ state: reducer(this.#snapshot.state, action) });

  #set(next: Partial<ChatSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...next };
    for (const listener of this.#listeners) listener();
  }

  /** The Chat page opened: starts the queue if needed and the page's timers. Returns the matching detach. */
  attach(): () => void {
    if (this.closed) return () => undefined;
    this.#pages += 1;
    if (this.#idle !== null) clearTimeout(this.#idle);
    this.#idle = null;
    if (this.#stopLoop === null) {
      this.#stopLoop = startEventLoop({
        onRegistering: () => {
          this.#live = null;
        },
        onInit: (data) => {
          const epoch = this.#snapshot.epoch + 1;
          this.#live = epoch;
          this.#set({ state: reducer(this.#snapshot.state, { type: "init", data }), epoch });
        },
        onEvents: (events) => this.dispatch({ type: "events", events, now: Date.now() }),
        onStatus: (status, detail) => {
          if (status !== this.#snapshot.status || (detail ?? "") !== this.#snapshot.statusDetail) {
            this.#set({ status, statusDetail: detail ?? "" });
          }
        },
      });
      chatSessionStarted(this.owner, this.close);
    }
    if (this.#pages === 1) this.#stopPageTimers = this.#startPageTimers();
    let attached = true;
    return () => {
      if (!attached) return;
      attached = false;
      this.#detach();
    };
  }

  #detach(): void {
    this.#pages -= 1;
    if (this.#pages > 0 || this.closed) return;
    this.#stopPageTimers?.();
    this.#stopPageTimers = null;
    this.#idle = setTimeout(() => void this.close(), KEEP_MS);
  }

  /** Typing expiry and the presence heartbeat run only while the page is open, as before. */
  #startPageTimers(): () => void {
    const typingTimer = setInterval(() => this.dispatch({ type: "typingExpire", now: Date.now() }), 3000);
    const beat = () =>
      zulip
        .post<{ presences?: Record<string, Presence>; server_timestamp?: number }>("/users/me/presence", {
          status: document.hasFocus() ? "active" : "idle",
          slim_presence: true,
        })
        .then((res) => {
          if (res.presences && !this.closed) {
            this.dispatch({ type: "presences", presences: res.presences, serverNow: res.server_timestamp ?? Date.now() / 1000 });
          }
        })
        .catch(() => undefined);
    void beat();
    const presenceTimer = setInterval(beat, 60000);
    return () => {
      clearInterval(typingTimer);
      clearInterval(presenceTimer);
    };
  }

  /** Stops polling and deletes the queue; settles once it is deleted. */
  close = (): Promise<void> => {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    if (this.#idle !== null) clearTimeout(this.#idle);
    this.#idle = null;
    this.#stopPageTimers?.();
    this.#stopPageTimers = null;
    chatSessionEnded(this.close);
    if (shared === this) shared = null;
    const stop = this.#stopLoop;
    this.#stopLoop = null;
    return stop ? stop() : Promise.resolve();
  };

  #makeActions(): ChatActions {
    const current = () => this.#snapshot.state;
    const lookup: SearchLookup = {
      channelId: (name) => {
        const n = name.toLowerCase();
        return Object.values(current().streams).find((s) => s.name.toLowerCase() === n)?.stream_id;
      },
      userId: (name) => {
        const n = name.toLowerCase();
        const users = Object.values(current().users);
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

    const loading = this.#loading;
    const fresh = this.#fresh;
    const lastTyping = this.#lastTyping;
    const dispatch = this.dispatch;

    /** Runs `load` as the one load of `key`; `live` is the epoch it counts for. */
    const track = async (key: string, live: number | null, load: () => Promise<void>) => {
      const done = load();
      const entry = { live, done };
      loading.set(key, entry);
      try {
        await done;
      } finally {
        if (loading.get(key) === entry) loading.delete(key);
      }
    };

    return {
      lookup,
      rewrite: {},
      dispatch,
      fresh: (view, epoch) => fresh.get(viewKey(view)) === epoch,
      loadView: async (view) => {
        const key = viewKey(view);
        for (;;) {
          const running = loading.get(key);
          if (running === undefined) break;
          // The same queue covers it: share that load. Otherwise wait for it and ask again with this queue.
          if (running.live === this.#live) return running.done;
          await running.done.catch(() => undefined);
        }
        const live = this.#live;
        if (live === null) fresh.delete(key);
        else fresh.set(key, live);
        try {
          await track(key, live, async () => {
            const res = await fetchPage(view, "newest", PAGE, 0);
            dispatch({
              type: "loaded",
              key,
              messages: res.messages,
              direction: "replace",
              foundOldest: res.found_oldest,
              foundNewest: true,
            });
          });
        } catch (error) {
          if (fresh.get(key) === live) fresh.delete(key);
          throw error;
        }
      },
      loadOlder: async (view) => {
        const key = viewKey(view);
        const list = current().lists[key];
        const oldest = list?.ids[0];
        if (!list || list.foundOldest || oldest === undefined || loading.has(key)) return;
        await track(key, OLDER, async () => {
          const res = await fetchPage(view, oldest, PAGE, 0);
          dispatch({ type: "loaded", key, messages: res.messages, direction: "older", foundOldest: res.found_oldest, foundNewest: true });
        });
      },
      async send(target, content) {
        if (target.kind === "channel") {
          await zulip.post("/messages", { type: "stream", to: target.streamId, topic: target.topic, content });
        } else {
          await zulip.post("/messages", { type: "direct", to: target.userIds, content });
        }
        lastTyping.delete(JSON.stringify(target));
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
        const me = current().me;
        const mine = message.reactions.find((r) => r.user_id === me && r.emoji_name === emojiName);
        const realm = current().realmEmoji[emojiName];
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
        const last = lastTyping.get(key);
        if (op === "start" && last !== undefined && now - last < 10000) return;
        if (op === "stop" && last === undefined) return;
        if (op === "start") lastTyping.set(key, now);
        else lastTyping.delete(key);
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
  }
}

let shared: ChatSession | null = null;

/** The chat session of `owner` (the signed-in person's id); another person's session ends here. */
export function chatSession(owner: string): ChatSession {
  if (shared !== null && shared.owner !== owner) void shared.close();
  shared ??= new ChatSession(owner);
  return shared;
}
