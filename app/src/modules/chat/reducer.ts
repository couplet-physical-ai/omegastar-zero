import { dmPeers, viewKey } from "./narrow";
import type {
  Message,
  Presence,
  Reaction,
  RegisterResponse,
  Stream,
  Subscription,
  User,
  UserStatus,
} from "./zulip";

/** Where an unread message lives, so counts can be summed per channel, topic and DM. */
export interface UnreadEntry {
  streamId?: number;
  topic?: string;
  dm?: string;
  mentioned: boolean;
}

export interface MessageList {
  ids: number[];
  foundOldest: boolean;
  foundNewest: boolean;
}

export interface RecentDm {
  userIds: number[];
  maxId: number;
}

export interface ChatState {
  ready: boolean;
  me: number;
  users: Record<number, User>;
  subscriptions: Record<number, Subscription>;
  streams: Record<number, Stream>;
  messages: Record<number, Message>;
  lists: Record<string, MessageList>;
  unread: Record<number, UnreadEntry>;
  recentDms: RecentDm[];
  presences: Record<number, Presence>;
  serverNow: number;
  statuses: Record<number, UserStatus>;
  /** View key → user id → expiry in ms since epoch. */
  typing: Record<string, Record<number, number>>;
  realmEmoji: Record<string, string>;
  editPolicy: EditPolicy;
}

/** What the realm lets people do to their own messages: edit at all, and for how long after sending (null is no limit). */
export interface EditPolicy {
  allowed: boolean;
  limitSeconds: number | null;
}

export const initialState: ChatState = {
  ready: false,
  me: 0,
  users: {},
  subscriptions: {},
  streams: {},
  messages: {},
  lists: {},
  unread: {},
  recentDms: [],
  presences: {},
  serverNow: 0,
  statuses: {},
  typing: {},
  realmEmoji: {},
  editPolicy: { allowed: true, limitSeconds: null },
};

export type ChatEvent = { type: string; [key: string]: unknown };

export type Action =
  | { type: "init"; data: RegisterResponse & { recent_private_conversations?: { user_ids: number[]; max_message_id: number }[] } }
  | {
      type: "loaded";
      key: string;
      messages: Message[];
      direction: "replace" | "older" | "newer";
      foundOldest: boolean;
      foundNewest: boolean;
    }
  | { type: "events"; events: ChatEvent[]; now: number }
  | { type: "streams"; streams: Stream[] }
  | { type: "subscriptions"; subscriptions: Subscription[] }
  | { type: "presences"; presences: Record<string, Presence>; serverNow: number }
  | { type: "typingExpire"; now: number };

const TYPING_MS = 15000;

export function dmKey(userIds: number[]): string {
  return [...userIds].toSorted((a, b) => a - b).join(",");
}

function topicKey(streamId: number, topic: string): string {
  return viewKey({ kind: "topic", streamId, topic });
}

/** The cached lists a message belongs to. */
export function listKeysFor(message: Message, me: number): string[] {
  if (message.type === "stream" && message.stream_id !== undefined) {
    return [viewKey({ kind: "channel", streamId: message.stream_id }), topicKey(message.stream_id, message.subject)];
  }
  return [viewKey({ kind: "dm", userIds: dmPeers(message, me) })];
}

function unreadEntryFor(message: Message, me: number, flags: string[]): UnreadEntry {
  const mentioned = flags.some((f) => f === "mentioned" || f === "wildcard_mentioned" || f === "stream_wildcard_mentioned");
  if (message.type === "stream" && message.stream_id !== undefined) {
    return { streamId: message.stream_id, topic: message.subject, mentioned };
  }
  return { dm: dmKey(dmPeers(message, me)), mentioned };
}

function insertSorted(ids: number[], id: number): number[] {
  if (ids.includes(id)) return ids;
  const last = ids[ids.length - 1];
  if (last === undefined || id > last) return [...ids, id];
  return [...ids, id].toSorted((a, b) => a - b);
}

function mergeIds(a: number[], b: number[]): number[] {
  return [...new Set([...a, ...b])].toSorted((x, y) => x - y);
}

function initState(data: Extract<Action, { type: "init" }>["data"]): ChatState {
  const me = data.user_id;
  const users: Record<number, User> = {};
  for (const user of [...(data.cross_realm_bots ?? []), ...data.realm_users]) users[user.user_id] = user;
  const subscriptions: Record<number, Subscription> = {};
  const streams: Record<number, Stream> = {};
  for (const sub of data.subscriptions) {
    subscriptions[sub.stream_id] = sub;
    streams[sub.stream_id] = sub;
  }
  const unread: Record<number, UnreadEntry> = {};
  const mentions = new Set(data.unread_msgs.mentions);
  for (const s of data.unread_msgs.streams) {
    for (const id of s.unread_message_ids) {
      unread[id] = { streamId: s.stream_id, topic: s.topic, mentioned: mentions.has(id) };
    }
  }
  for (const p of data.unread_msgs.pms) {
    const other = p.other_user_id ?? p.sender_id ?? me;
    for (const id of p.unread_message_ids) unread[id] = { dm: dmKey([other]), mentioned: mentions.has(id) };
  }
  for (const h of data.unread_msgs.huddles) {
    const peers = h.user_ids_string
      .split(",")
      .map(Number)
      .filter((id) => id !== me);
    for (const id of h.unread_message_ids) unread[id] = { dm: dmKey(peers), mentioned: mentions.has(id) };
  }
  const presences: Record<number, Presence> = {};
  for (const [id, p] of Object.entries(data.presences ?? {})) presences[Number(id)] = p;
  const statuses: Record<number, UserStatus> = {};
  for (const [id, s] of Object.entries(data.user_status ?? {})) statuses[Number(id)] = s;
  const realmEmoji: Record<string, string> = {};
  for (const e of Object.values(data.realm_emoji ?? {})) {
    if (!e.deactivated) realmEmoji[e.name] = e.source_url;
  }
  const recentDms = (data.recent_private_conversations ?? []).map((c) => ({
    userIds: c.user_ids.length ? [...c.user_ids].toSorted((a, b) => a - b) : [me],
    maxId: c.max_message_id,
  }));
  return {
    ...initialState,
    ready: true,
    me,
    users,
    subscriptions,
    streams,
    unread,
    recentDms,
    presences,
    serverNow: data.server_timestamp,
    statuses,
    realmEmoji,
    editPolicy: { allowed: data.realm_allow_message_editing !== false, limitSeconds: data.realm_message_content_edit_limit_seconds ?? null },
  };
}

function bumpRecentDm(recent: RecentDm[], userIds: number[], id: number): RecentDm[] {
  const key = dmKey(userIds);
  const rest = recent.filter((r) => dmKey(r.userIds) !== key);
  return [{ userIds: [...userIds].toSorted((a, b) => a - b), maxId: id }, ...rest].toSorted((a, b) => b.maxId - a.maxId);
}

function addMessage(state: ChatState, message: Message, flags: string[]): ChatState {
  const stored: Message = { ...message, flags, reactions: message.reactions ?? [] };
  const lists = { ...state.lists };
  for (const key of listKeysFor(stored, state.me)) {
    const list = lists[key];
    if (list?.foundNewest) lists[key] = { ...list, ids: insertSorted(list.ids, stored.id) };
  }
  const unread = { ...state.unread };
  if (!flags.includes("read") && stored.sender_id !== state.me) {
    unread[stored.id] = unreadEntryFor(stored, state.me, flags);
  }
  const typing = { ...state.typing };
  for (const key of listKeysFor(stored, state.me)) {
    const who = typing[key];
    if (who && stored.sender_id in who) {
      const rest = { ...who };
      delete rest[stored.sender_id];
      typing[key] = rest;
    }
  }
  const recentDms = stored.type === "private" ? bumpRecentDm(state.recentDms, dmPeers(stored, state.me), stored.id) : state.recentDms;
  return { ...state, messages: { ...state.messages, [stored.id]: stored }, lists, unread, typing, recentDms };
}

function removeMessages(state: ChatState, ids: number[]): ChatState {
  const gone = new Set(ids);
  const messages = { ...state.messages };
  const unread = { ...state.unread };
  for (const id of ids) {
    delete messages[id];
    delete unread[id];
  }
  const lists: Record<string, MessageList> = {};
  for (const [key, list] of Object.entries(state.lists)) {
    lists[key] = list.ids.some((id) => gone.has(id)) ? { ...list, ids: list.ids.filter((id) => !gone.has(id)) } : list;
  }
  return { ...state, messages, unread, lists };
}

function updateMessage(state: ChatState, event: ChatEvent): ChatState {
  const id = Number(event.message_id);
  const ids = Array.isArray(event.message_ids) ? (event.message_ids as number[]) : [id];
  const messages = { ...state.messages };
  let lists = state.lists;
  const unread = { ...state.unread };
  const current = messages[id];
  if (current && typeof event.rendered_content === "string") {
    messages[id] = {
      ...current,
      content: event.rendered_content,
      last_edit_timestamp: typeof event.edit_timestamp === "number" ? event.edit_timestamp : current.last_edit_timestamp,
    };
  }
  const newTopic = typeof event.subject === "string" ? event.subject : typeof event.topic === "string" ? event.topic : undefined;
  const newStream = typeof event.new_stream_id === "number" ? event.new_stream_id : undefined;
  if (newTopic !== undefined || newStream !== undefined) {
    const affected = new Set<string>();
    for (const mid of ids) {
      const m = messages[mid];
      const u = unread[mid];
      if (u?.streamId !== undefined) unread[mid] = { ...u, topic: newTopic ?? u.topic, streamId: newStream ?? u.streamId };
      if (!m) continue;
      for (const key of listKeysFor(m, state.me)) affected.add(key);
      const next = { ...m, subject: newTopic ?? m.subject, stream_id: newStream ?? m.stream_id };
      messages[mid] = next;
      for (const key of listKeysFor(next, state.me)) affected.add(key);
    }
    lists = { ...lists };
    for (const key of affected) {
      const list = lists[key];
      if (!list) continue;
      let next = list.ids.filter((mid) => {
        const m = messages[mid];
        return !m || !ids.includes(mid) || listKeysFor(m, state.me).includes(key);
      });
      if (list.foundNewest) {
        for (const mid of ids) {
          const m = messages[mid];
          if (m && listKeysFor(m, state.me).includes(key)) next = insertSorted(next, mid);
        }
      }
      lists[key] = { ...list, ids: next };
    }
  }
  return { ...state, messages, lists, unread };
}

function sameReaction(a: Reaction, e: ChatEvent): boolean {
  return a.user_id === e.user_id && a.emoji_name === e.emoji_name;
}

function applyReaction(state: ChatState, event: ChatEvent): ChatState {
  const id = Number(event.message_id);
  const message = state.messages[id];
  if (!message) return state;
  let reactions = message.reactions;
  if (event.op === "add") {
    if (reactions.some((r) => sameReaction(r, event))) return state;
    reactions = [
      ...reactions,
      {
        emoji_name: String(event.emoji_name),
        emoji_code: String(event.emoji_code ?? ""),
        reaction_type: String(event.reaction_type ?? "unicode_emoji"),
        user_id: Number(event.user_id),
      },
    ];
  } else {
    reactions = reactions.filter((r) => !sameReaction(r, event));
  }
  return { ...state, messages: { ...state.messages, [id]: { ...message, reactions } } };
}

type FlagDetails = Record<string, { type: string; stream_id?: number; topic?: string; user_ids?: number[]; mentioned?: boolean }>;

function applyFlags(state: ChatState, event: ChatEvent): ChatState {
  const flag = String(event.flag);
  const ids = (event.messages as number[] | undefined) ?? [];
  const add = event.op === "add";
  const messages = { ...state.messages };
  const touched = event.all === true && add ? Object.keys(messages).map(Number) : ids;
  for (const id of touched) {
    const m = messages[id];
    if (!m) continue;
    const has = m.flags.includes(flag);
    if (add && !has) messages[id] = { ...m, flags: [...m.flags, flag] };
    if (!add && has) messages[id] = { ...m, flags: m.flags.filter((f) => f !== flag) };
  }
  if (flag !== "read") return { ...state, messages };
  let unread = { ...state.unread };
  if (add) {
    if (event.all === true) unread = {};
    for (const id of ids) delete unread[id];
  } else {
    const details = (event.message_details as FlagDetails | undefined) ?? {};
    for (const id of ids) {
      const m = messages[id];
      const d = details[String(id)];
      if (m) unread[id] = unreadEntryFor(m, state.me, m.flags);
      else if (d?.type === "stream" && d.stream_id !== undefined) {
        unread[id] = { streamId: d.stream_id, topic: d.topic ?? "", mentioned: d.mentioned === true };
      } else if (d) unread[id] = { dm: dmKey((d.user_ids ?? []).length ? (d.user_ids ?? []) : [state.me]), mentioned: d.mentioned === true };
    }
  }
  return { ...state, messages, unread };
}

function applySubscription(state: ChatState, event: ChatEvent): ChatState {
  const subscriptions = { ...state.subscriptions };
  const streams = { ...state.streams };
  if (event.op === "add") {
    for (const added of (event.subscriptions as (Subscription & { subscribers?: number[] })[]) ?? []) {
      const { subscribers, ...sub } = added;
      // Zulip counts a channel's subscribers before adding this one, so a channel just created reads 0.
      // The person this event is for is a subscriber now, and so is everyone the event lists.
      if (sub.subscriber_count !== undefined || subscribers !== undefined) {
        sub.subscriber_count = Math.max(sub.subscriber_count ?? 0, subscribers?.length ?? 0, 1);
      }
      subscriptions[sub.stream_id] = sub;
      streams[sub.stream_id] = sub;
    }
  } else if (event.op === "remove") {
    for (const sub of (event.subscriptions as { stream_id: number }[]) ?? []) delete subscriptions[sub.stream_id];
  } else if (event.op === "update") {
    const id = Number(event.stream_id);
    const sub = subscriptions[id];
    const property = String(event.property);
    if (sub) {
      const key = property === "in_home_view" ? "is_muted" : property;
      const value = property === "in_home_view" ? !event.value : event.value;
      subscriptions[id] = { ...sub, [key]: value };
    }
  } else if (event.op === "peer_add" || event.op === "peer_remove") {
    const delta = (event.op === "peer_add" ? 1 : -1) * ((event.user_ids as number[] | undefined)?.length ?? 1);
    for (const id of (event.stream_ids as number[] | undefined) ?? []) {
      const sub = subscriptions[id];
      if (sub) subscriptions[id] = { ...sub, subscriber_count: Math.max(0, (sub.subscriber_count ?? 0) + delta) };
    }
  }
  return { ...state, subscriptions, streams };
}

function applyStream(state: ChatState, event: ChatEvent): ChatState {
  const streams = { ...state.streams };
  const subscriptions = { ...state.subscriptions };
  if (event.op === "create") {
    for (const s of (event.streams as Stream[]) ?? []) streams[s.stream_id] = s;
  } else if (event.op === "delete") {
    for (const s of (event.streams as Stream[] | undefined) ?? []) {
      delete streams[s.stream_id];
      delete subscriptions[s.stream_id];
    }
    for (const id of (event.stream_ids as number[] | undefined) ?? []) {
      delete streams[id];
      delete subscriptions[id];
    }
  } else if (event.op === "update") {
    const id = Number(event.stream_id);
    const property = String(event.property);
    const s = streams[id];
    if (s) streams[id] = { ...s, [property]: event.value };
    const sub = subscriptions[id];
    if (sub) subscriptions[id] = { ...sub, [property]: event.value };
  }
  return { ...state, streams, subscriptions };
}

/** View keys a typing notification applies to. */
export function typingKeys(event: ChatEvent, me: number): string[] {
  if (event.message_type === "stream" && typeof event.stream_id === "number") {
    return [viewKey({ kind: "channel", streamId: event.stream_id }), topicKey(event.stream_id, String(event.topic ?? ""))];
  }
  const recipients = ((event.recipients as { user_id: number }[] | undefined) ?? []).map((r) => r.user_id).filter((id) => id !== me);
  return [viewKey({ kind: "dm", userIds: recipients.length ? recipients : [me] })];
}

function applyTyping(state: ChatState, event: ChatEvent, now: number): ChatState {
  const sender = (event.sender as { user_id?: number } | undefined)?.user_id;
  if (sender === undefined || sender === state.me) return state;
  const typing = { ...state.typing };
  for (const key of typingKeys(event, state.me)) {
    const who = { ...typing[key] };
    if (event.op === "start") who[sender] = now + TYPING_MS;
    else delete who[sender];
    typing[key] = who;
  }
  return { ...state, typing };
}

function applyPresence(state: ChatState, event: ChatEvent): ChatState {
  const presences = { ...state.presences };
  if (event.presences && typeof event.presences === "object") {
    for (const [id, p] of Object.entries(event.presences as Record<string, Presence>)) presences[Number(id)] = p;
  } else if (typeof event.user_id === "number") {
    const clients = Object.values((event.presence as Record<string, { status: string; timestamp: number }>) ?? {});
    const prev = presences[event.user_id] ?? {};
    let next: Presence = { ...prev };
    for (const c of clients) {
      if (c.status === "active") next = { ...next, active_timestamp: Math.max(next.active_timestamp ?? 0, c.timestamp) };
      next = { ...next, idle_timestamp: Math.max(next.idle_timestamp ?? 0, c.timestamp) };
    }
    presences[event.user_id] = next;
  }
  const serverNow = typeof event.server_timestamp === "number" ? event.server_timestamp : state.serverNow;
  return { ...state, presences, serverNow };
}

function applyRealmUser(state: ChatState, event: ChatEvent): ChatState {
  const person = event.person as (Partial<User> & { user_id: number }) | undefined;
  if (!person) return state;
  const users = { ...state.users };
  if (event.op === "add") users[person.user_id] = person as User;
  else if (event.op === "remove") {
    const u = users[person.user_id];
    if (u) users[person.user_id] = { ...u, is_active: false };
  } else {
    const u = users[person.user_id];
    if (u) users[person.user_id] = { ...u, ...person };
  }
  return { ...state, users };
}

function applyStatus(state: ChatState, event: ChatEvent): ChatState {
  const id = Number(event.user_id);
  const prev = state.statuses[id] ?? {};
  const next: UserStatus = { ...prev };
  for (const key of ["status_text", "emoji_name", "emoji_code", "reaction_type", "away"] as const) {
    if (key in event) (next as Record<string, unknown>)[key] = event[key];
  }
  return { ...state, statuses: { ...state.statuses, [id]: next } };
}

/** Keeps the edit policy current when an admin changes the realm's message-editing settings. */
function applyRealm(state: ChatState, event: ChatEvent): ChatState {
  let changes: Record<string, unknown> = {};
  if (event.op === "update") changes = { [String(event.property)]: event.value };
  else if (event.op === "update_dict") changes = (event.data as Record<string, unknown> | undefined) ?? {};
  const policy = { ...state.editPolicy };
  if ("allow_message_editing" in changes) policy.allowed = changes.allow_message_editing !== false;
  if ("message_content_edit_limit_seconds" in changes) {
    const limit = changes.message_content_edit_limit_seconds;
    policy.limitSeconds = typeof limit === "number" ? limit : null;
  }
  if (policy.allowed === state.editPolicy.allowed && policy.limitSeconds === state.editPolicy.limitSeconds) return state;
  return { ...state, editPolicy: policy };
}

export function applyEvent(state: ChatState, event: ChatEvent, now: number): ChatState {
  switch (event.type) {
    case "message":
      return addMessage(state, event.message as Message, (event.flags as string[] | undefined) ?? []);
    case "update_message":
      return updateMessage(state, event);
    case "delete_message":
      return removeMessages(state, Array.isArray(event.message_ids) ? (event.message_ids as number[]) : [Number(event.message_id)]);
    case "reaction":
      return applyReaction(state, event);
    case "update_message_flags":
      return applyFlags(state, event);
    case "subscription":
      return applySubscription(state, event);
    case "stream":
      return applyStream(state, event);
    case "typing":
      return applyTyping(state, event, now);
    case "presence":
      return applyPresence(state, event);
    case "realm_user":
      return applyRealmUser(state, event);
    case "user_status":
      return applyStatus(state, event);
    case "realm":
      return applyRealm(state, event);
    case "realm_emoji": {
      const realmEmoji: Record<string, string> = {};
      for (const e of Object.values((event.realm_emoji as Record<string, { name: string; source_url: string; deactivated?: boolean }>) ?? {})) {
        if (!e.deactivated) realmEmoji[e.name] = e.source_url;
      }
      return { ...state, realmEmoji };
    }
    default:
      return state;
  }
}

function applyLoaded(state: ChatState, action: Extract<Action, { type: "loaded" }>): ChatState {
  const messages = { ...state.messages };
  for (const m of action.messages) messages[m.id] = { ...m, reactions: m.reactions ?? [], flags: m.flags ?? [] };
  const ids = action.messages.map((m) => m.id);
  const prev = state.lists[action.key];
  let list: MessageList;
  if (action.direction === "replace" || !prev) {
    list = { ids: mergeIds([], ids), foundOldest: action.foundOldest, foundNewest: action.foundNewest };
  } else if (action.direction === "older") {
    list = { ids: mergeIds(prev.ids, ids), foundOldest: action.foundOldest, foundNewest: prev.foundNewest };
  } else {
    list = { ids: mergeIds(prev.ids, ids), foundOldest: prev.foundOldest, foundNewest: action.foundNewest };
  }
  return { ...state, messages, lists: { ...state.lists, [action.key]: list } };
}

export function reducer(state: ChatState, action: Action): ChatState {
  switch (action.type) {
    case "init":
      return initState(action.data);
    case "loaded":
      return applyLoaded(state, action);
    case "events":
      return action.events.reduce((s, e) => applyEvent(s, e, action.now), state);
    case "streams": {
      const streams = { ...state.streams };
      for (const s of action.streams) streams[s.stream_id] = s;
      return { ...state, streams };
    }
    case "subscriptions": {
      const subscriptions = { ...state.subscriptions };
      for (const sub of action.subscriptions) subscriptions[sub.stream_id] = sub;
      return { ...state, subscriptions };
    }
    case "presences": {
      const presences = { ...state.presences };
      for (const [id, p] of Object.entries(action.presences)) presences[Number(id)] = p;
      return { ...state, presences, serverNow: action.serverNow };
    }
    case "typingExpire": {
      let changed = false;
      const typing: ChatState["typing"] = {};
      for (const [key, who] of Object.entries(state.typing)) {
        const kept: Record<number, number> = {};
        for (const [id, until] of Object.entries(who)) {
          if (until > action.now) kept[Number(id)] = until;
          else changed = true;
        }
        typing[key] = kept;
      }
      return changed ? { ...state, typing } : state;
    }
  }
}

export interface UnreadCounts {
  channels: Record<number, number>;
  topics: Record<string, number>;
  dms: Record<string, number>;
  mentions: Record<number, number>;
}

export function unreadCounts(unread: ChatState["unread"]): UnreadCounts {
  const counts: UnreadCounts = { channels: {}, topics: {}, dms: {}, mentions: {} };
  for (const entry of Object.values(unread)) {
    if (entry.streamId !== undefined) {
      counts.channels[entry.streamId] = (counts.channels[entry.streamId] ?? 0) + 1;
      const tk = topicKey(entry.streamId, entry.topic ?? "");
      counts.topics[tk] = (counts.topics[tk] ?? 0) + 1;
      if (entry.mentioned) counts.mentions[entry.streamId] = (counts.mentions[entry.streamId] ?? 0) + 1;
    } else if (entry.dm !== undefined) {
      counts.dms[entry.dm] = (counts.dms[entry.dm] ?? 0) + 1;
    }
  }
  return counts;
}

export type PresenceState = "active" | "idle" | "offline";

/** Active within the last two and a half minutes, idle within the hour's presence window, else offline. */
export function presenceOf(p: Presence | undefined, serverNow: number): PresenceState {
  if (!p) return "offline";
  if (p.active_timestamp !== undefined && serverNow - p.active_timestamp < 140) return "active";
  if (p.idle_timestamp !== undefined && serverNow - p.idle_timestamp < 140) return "idle";
  return "offline";
}
