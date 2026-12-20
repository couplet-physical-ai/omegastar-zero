import { describe, expect, it } from "vitest";

import { type Action, type ChatState, initialState, presenceOf, reducer, typingKeys, unreadCounts } from "./reducer";
import type { Message, RegisterResponse } from "./zulip";

const ME = 8;

function register(over: Partial<RegisterResponse> = {}): RegisterResponse {
  return {
    queue_id: "q",
    last_event_id: -1,
    user_id: ME,
    full_name: "Me",
    realm_users: [
      { user_id: 8, full_name: "Me", email: "u8@x.test", is_bot: false },
      { user_id: 11, full_name: "Lin", email: "u11@x.test", is_bot: false },
    ],
    cross_realm_bots: [{ user_id: 1, full_name: "Notification Bot", email: "bot@x.test", is_bot: true }],
    subscriptions: [{ stream_id: 4, name: "engineering", description: "", is_muted: false, invite_only: false, subscriber_count: 3 }],
    unread_msgs: {
      streams: [{ stream_id: 4, topic: "perf", unread_message_ids: [1, 2] }],
      pms: [{ other_user_id: 11, unread_message_ids: [3] }],
      huddles: [{ user_ids_string: "8,11,12", unread_message_ids: [4] }],
      mentions: [2],
    },
    presences: { "11": { active_timestamp: 100, idle_timestamp: 100 } },
    user_status: { "11": { status_text: "Busy" } },
    server_timestamp: 120,
    realm_emoji: { "1": { id: "1", name: "party", source_url: "/user_avatars/2/emoji/1.png" }, "2": { id: "2", name: "old", source_url: "x", deactivated: true } },
    ...over,
  };
}

function msg(over: Partial<Message> = {}): Message {
  return {
    id: 10,
    sender_id: 11,
    sender_full_name: "Lin",
    content: "<p>hi</p>",
    timestamp: 1,
    type: "stream",
    stream_id: 4,
    subject: "perf",
    display_recipient: "engineering",
    reactions: [],
    flags: [],
    ...over,
  };
}

const dmMsg = (over: Partial<Message> = {}) =>
  msg({
    type: "private",
    stream_id: undefined,
    subject: "",
    display_recipient: [
      { id: 8, full_name: "Me", email: "" },
      { id: 11, full_name: "Lin", email: "" },
    ],
    ...over,
  });

function run(state: ChatState, ...actions: Action[]): ChatState {
  return actions.reduce(reducer, state);
}

const init = (over?: Partial<RegisterResponse>) =>
  run(initialState, {
    type: "init",
    data: { ...register(over), recent_private_conversations: [{ user_ids: [11], max_message_id: 3 }, { user_ids: [], max_message_id: 1 }] },
  });

const events = (...evs: Record<string, unknown>[]): Action => ({
  type: "events",
  events: evs.map((e) => ({ type: "", ...e })) as Extract<Action, { type: "events" }>["events"],
  now: 1000,
});

const loaded = (key: string, messages: Message[], over: Partial<Extract<Action, { type: "loaded" }>> = {}): Action => ({
  type: "loaded",
  key,
  messages,
  direction: "replace",
  foundOldest: true,
  foundNewest: true,
  ...over,
});

describe("init", () => {
  it("indexes users, subscriptions, unreads, presence, status and emoji", () => {
    const s = init();
    expect(s.ready).toBe(true);
    expect(s.me).toBe(ME);
    expect(s.users[11]?.full_name).toBe("Lin");
    expect(s.users[1]?.full_name).toBe("Notification Bot");
    expect(s.subscriptions[4]?.name).toBe("engineering");
    expect(s.streams[4]?.name).toBe("engineering");
    expect(s.unread[1]).toEqual({ streamId: 4, topic: "perf", mentioned: false });
    expect(s.unread[2]?.mentioned).toBe(true);
    expect(s.unread[3]).toEqual({ dm: "11", mentioned: false });
    expect(s.unread[4]).toEqual({ dm: "11,12", mentioned: false });
    expect(s.presences[11]?.active_timestamp).toBe(100);
    expect(s.statuses[11]?.status_text).toBe("Busy");
    expect(s.realmEmoji).toEqual({ party: "/user_avatars/2/emoji/1.png" });
    expect(s.recentDms).toEqual([
      { userIds: [11], maxId: 3 },
      { userIds: [8], maxId: 1 },
    ]);
    expect(s.serverNow).toBe(120);
  });

  it("files a dm unread under the sender when no other user is given", () => {
    const s = init({ unread_msgs: { streams: [], pms: [{ sender_id: 12, unread_message_ids: [5] }, { unread_message_ids: [6] }], huddles: [], mentions: [] } });
    expect(s.unread[5]?.dm).toBe("12");
    expect(s.unread[6]?.dm).toBe("8");
  });
});

describe("unread counts", () => {
  it("sums per channel, topic, dm and mention", () => {
    expect(unreadCounts(init().unread)).toEqual({
      channels: { 4: 2 },
      topics: { "t:4:perf": 2 },
      dms: { "11": 1, "11,12": 1 },
      mentions: { 4: 1 },
    });
  });
});

describe("loading", () => {
  it("replaces, then merges older and newer pages in order", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 20 }), msg({ id: 21 })], { foundOldest: false, foundNewest: false }));
    expect(s.lists["c:4"]).toEqual({ ids: [20, 21], foundOldest: false, foundNewest: false });
    s = run(s, loaded("c:4", [msg({ id: 18 }), msg({ id: 20 })], { direction: "older", foundOldest: true, foundNewest: true }));
    expect(s.lists["c:4"]).toEqual({ ids: [18, 20, 21], foundOldest: true, foundNewest: false });
    s = run(s, loaded("c:4", [msg({ id: 22 })], { direction: "newer", foundOldest: false, foundNewest: true }));
    expect(s.lists["c:4"]).toEqual({ ids: [18, 20, 21, 22], foundOldest: true, foundNewest: true });
    expect(s.messages[22]?.reactions).toEqual([]);
  });

  it("treats a page for an unknown list as a replace", () => {
    const s = run(init(), loaded("c:9", [msg({ id: 5 })], { direction: "older", foundOldest: false, foundNewest: true }));
    expect(s.lists["c:9"]).toEqual({ ids: [5], foundOldest: false, foundNewest: true });
  });
});

describe("message events", () => {
  it("appends to complete channel and topic lists and marks unread", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 9 })]), loaded("t:4:perf", [msg({ id: 9 })]), loaded("t:4:other", []));
    s = run(s, events({ type: "message", message: msg({ id: 10 }), flags: [] }));
    expect(s.lists["c:4"]?.ids).toEqual([9, 10]);
    expect(s.lists["t:4:perf"]?.ids).toEqual([9, 10]);
    expect(s.lists["t:4:other"]?.ids).toEqual([]);
    expect(s.unread[10]).toEqual({ streamId: 4, topic: "perf", mentioned: false });
    expect(s.messages[10]?.flags).toEqual([]);
  });

  it("does not append to a list that has not reached the newest message", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 9 })], { foundNewest: false }));
    s = run(s, events({ type: "message", message: msg({ id: 10 }), flags: [] }));
    expect(s.lists["c:4"]?.ids).toEqual([9]);
  });

  it("keeps ids sorted and unique when events arrive out of order", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 9 }), msg({ id: 12 })]));
    s = run(s, events({ type: "message", message: msg({ id: 11 }), flags: [] }, { type: "message", message: msg({ id: 11 }), flags: [] }));
    expect(s.lists["c:4"]?.ids).toEqual([9, 11, 12]);
  });

  it("does not count own or already-read messages as unread and records mentions", () => {
    let s = init();
    s = run(
      s,
      events(
        { type: "message", message: msg({ id: 30, sender_id: ME }), flags: [] },
        { type: "message", message: msg({ id: 31 }), flags: ["read"] },
        { type: "message", message: msg({ id: 32 }), flags: ["mentioned"] },
        { type: "message", message: msg({ id: 33 }), flags: ["wildcard_mentioned"] },
        { type: "message", message: msg({ id: 34 }) },
      ),
    );
    expect(s.unread[30]).toBeUndefined();
    expect(s.unread[31]).toBeUndefined();
    expect(s.unread[32]?.mentioned).toBe(true);
    expect(s.unread[33]?.mentioned).toBe(true);
    expect(s.unread[34]?.mentioned).toBe(false);
  });

  it("files dms under the peers, bumps recent dms and clears their typing", () => {
    let s = run(init(), events({ type: "typing", op: "start", message_type: "direct", sender: { user_id: 11 }, recipients: [{ user_id: 8 }, { user_id: 11 }] }));
    expect(s.typing["d:11"]?.[11]).toBe(16000);
    s = run(s, loaded("d:11", []), events({ type: "message", message: dmMsg({ id: 40 }), flags: [] }));
    expect(s.lists["d:11"]?.ids).toEqual([40]);
    expect(s.unread[40]).toEqual({ dm: "11", mentioned: false });
    expect(s.recentDms[0]).toEqual({ userIds: [11], maxId: 40 });
    expect(s.recentDms).toHaveLength(2);
    expect(s.typing["d:11"]).toEqual({});
  });

  it("edits content and timestamp", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 9 })]));
    s = run(s, events({ type: "update_message", message_id: 9, rendered_content: "<p>new</p>", edit_timestamp: 77 }));
    expect(s.messages[9]?.content).toBe("<p>new</p>");
    expect(s.messages[9]?.last_edit_timestamp).toBe(77);
    s = run(s, events({ type: "update_message", message_id: 9, rendered_content: "<p>again</p>" }));
    expect(s.messages[9]?.last_edit_timestamp).toBe(77);
    expect(run(s, events({ type: "update_message", message_id: 999, rendered_content: "x" })).messages[999]).toBeUndefined();
  });

  it("moves messages between topics", () => {
    let s = run(
      init(),
      loaded("c:4", [msg({ id: 1 }), msg({ id: 2 })]),
      loaded("t:4:perf", [msg({ id: 1 }), msg({ id: 2 })]),
      loaded("t:4:speed", [msg({ id: 3, subject: "speed" })]),
    );
    s = run(s, events({ type: "update_message", message_id: 1, message_ids: [1], subject: "speed", stream_id: 4 }));
    expect(s.messages[1]?.subject).toBe("speed");
    expect(s.lists["t:4:perf"]?.ids).toEqual([2]);
    expect(s.lists["t:4:speed"]?.ids).toEqual([1, 3]);
    expect(s.lists["c:4"]?.ids).toEqual([1, 2]);
    expect(s.unread[1]).toEqual({ streamId: 4, topic: "speed", mentioned: false });
  });

  it("moves messages to another channel", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 }), msg({ id: 2 })]), loaded("c:5", []), loaded("t:5:perf", [], { foundNewest: false }));
    s = run(s, events({ type: "update_message", message_id: 2, message_ids: [2, 77], new_stream_id: 5 }));
    expect(s.lists["c:4"]?.ids).toEqual([1]);
    expect(s.lists["c:5"]?.ids).toEqual([2]);
    expect(s.lists["t:5:perf"]?.ids).toEqual([]);
    expect(s.messages[2]?.stream_id).toBe(5);
    expect(s.messages[2]?.subject).toBe("perf");
  });

  it("updates unread entries of moved messages that are not loaded", () => {
    const s = run(init(), events({ type: "update_message", message_id: 1, message_ids: [1, 3], topic: "renamed" }));
    expect(s.unread[1]).toEqual({ streamId: 4, topic: "renamed", mentioned: false });
    expect(s.unread[3]).toEqual({ dm: "11", mentioned: false });
  });

  it("deletes messages everywhere", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 }), msg({ id: 2 })]), loaded("d:11", [dmMsg({ id: 3 })]));
    s = run(s, events({ type: "delete_message", message_ids: [1] }, { type: "delete_message", message_id: 3 }));
    expect(s.messages[1]).toBeUndefined();
    expect(s.lists["c:4"]?.ids).toEqual([2]);
    expect(s.lists["d:11"]?.ids).toEqual([]);
    expect(s.unread[1]).toBeUndefined();
    expect(s.unread[3]).toBeUndefined();
    expect(s.unread[2]).toBeDefined();
  });
});

describe("reactions", () => {
  it("adds once and removes by user and emoji", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 })]));
    const add = { type: "reaction", op: "add", message_id: 1, user_id: 11, emoji_name: "tada", emoji_code: "1f389", reaction_type: "unicode_emoji" };
    s = run(s, events(add, add, { ...add, user_id: 8 }));
    expect(s.messages[1]?.reactions).toEqual([
      { emoji_name: "tada", emoji_code: "1f389", reaction_type: "unicode_emoji", user_id: 11 },
      { emoji_name: "tada", emoji_code: "1f389", reaction_type: "unicode_emoji", user_id: 8 },
    ]);
    s = run(s, events({ type: "reaction", op: "remove", message_id: 1, user_id: 11, emoji_name: "tada" }));
    expect(s.messages[1]?.reactions.map((r) => r.user_id)).toEqual([8]);
    expect(run(s, events({ ...add, message_id: 404 }))).toBe(s);
  });

  it("defaults missing emoji code and type", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 })]));
    s = run(s, events({ type: "reaction", op: "add", message_id: 1, user_id: 11, emoji_name: "x" }));
    expect(s.messages[1]?.reactions[0]).toEqual({ emoji_name: "x", emoji_code: "", reaction_type: "unicode_emoji", user_id: 11 });
  });
});

describe("flags", () => {
  it("marks messages read and unread", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 }), msg({ id: 2 })]));
    s = run(s, events({ type: "update_message_flags", op: "add", flag: "read", messages: [1], all: false }));
    expect(s.unread[1]).toBeUndefined();
    expect(s.unread[2]).toBeDefined();
    expect(s.messages[1]?.flags).toEqual(["read"]);
    s = run(s, events({ type: "update_message_flags", op: "add", flag: "read", messages: [1] }));
    expect(s.messages[1]?.flags).toEqual(["read"]);
    s = run(s, events({ type: "update_message_flags", op: "remove", flag: "read", messages: [1] }));
    expect(s.unread[1]).toEqual({ streamId: 4, topic: "perf", mentioned: false });
    expect(s.messages[1]?.flags).toEqual([]);
  });

  it("marks everything read", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 })]));
    s = run(s, events({ type: "update_message_flags", op: "add", flag: "read", messages: [], all: true }));
    expect(s.unread).toEqual({});
    expect(s.messages[1]?.flags).toContain("read");
  });

  it("restores unloaded unreads from message details", () => {
    let s = run(init(), events({ type: "update_message_flags", op: "add", flag: "read", messages: [], all: true }));
    s = run(
      s,
      events({
        type: "update_message_flags",
        op: "remove",
        flag: "read",
        messages: [50, 51, 52, 53],
        message_details: {
          50: { type: "stream", stream_id: 4, topic: "perf", mentioned: true },
          51: { type: "private", user_ids: [11] },
          52: { type: "private", user_ids: [] },
          53: { type: "stream", stream_id: 4 },
        },
      }),
    );
    expect(s.unread[50]).toEqual({ streamId: 4, topic: "perf", mentioned: true });
    expect(s.unread[51]).toEqual({ dm: "11", mentioned: false });
    expect(s.unread[52]).toEqual({ dm: "8", mentioned: false });
    expect(s.unread[53]).toEqual({ streamId: 4, topic: "", mentioned: false });
  });

  it("tracks other flags without touching unreads", () => {
    let s = run(init(), loaded("c:4", [msg({ id: 1 })]));
    s = run(s, events({ type: "update_message_flags", op: "add", flag: "starred", messages: [1] }));
    expect(s.messages[1]?.flags).toEqual(["starred"]);
    expect(s.unread[1]).toBeDefined();
  });
});

describe("subscriptions and channels", () => {
  it("adds, mutes and removes subscriptions", () => {
    let s = init();
    s = run(s, events({ type: "subscription", op: "add", subscriptions: [{ stream_id: 7, name: "random", description: "", is_muted: false, invite_only: false }] }));
    expect(s.subscriptions[7]?.name).toBe("random");
    expect(s.streams[7]?.name).toBe("random");
    s = run(s, events({ type: "subscription", op: "update", stream_id: 7, property: "is_muted", value: true }));
    expect(s.subscriptions[7]?.is_muted).toBe(true);
    s = run(s, events({ type: "subscription", op: "update", stream_id: 7, property: "in_home_view", value: true }));
    expect(s.subscriptions[7]?.is_muted).toBe(false);
    s = run(s, events({ type: "subscription", op: "peer_add", stream_ids: [4], user_ids: [12, 13] }));
    expect(s.subscriptions[4]?.subscriber_count).toBe(5);
    s = run(s, events({ type: "subscription", op: "peer_remove", stream_ids: [4], user_ids: [12] }));
    expect(s.subscriptions[4]?.subscriber_count).toBe(4);
    s = run(s, events({ type: "subscription", op: "remove", subscriptions: [{ stream_id: 7 }] }));
    expect(s.subscriptions[7]).toBeUndefined();
    expect(s.streams[7]?.name).toBe("random");
  });

  it("creates, renames and deletes channels", () => {
    let s = init();
    s = run(s, events({ type: "stream", op: "create", streams: [{ stream_id: 9, name: "new", description: "", invite_only: false }] }));
    expect(s.streams[9]?.name).toBe("new");
    s = run(s, events({ type: "stream", op: "update", stream_id: 4, property: "name", value: "eng" }));
    expect(s.streams[4]?.name).toBe("eng");
    expect(s.subscriptions[4]?.name).toBe("eng");
    s = run(s, events({ type: "stream", op: "delete", streams: [{ stream_id: 9 }] }, { type: "stream", op: "delete", stream_ids: [4] }));
    expect(s.streams[9]).toBeUndefined();
    expect(s.streams[4]).toBeUndefined();
    expect(s.subscriptions[4]).toBeUndefined();
  });

  it("merges the channel browser's list", () => {
    const s = run(init(), { type: "streams", streams: [{ stream_id: 12, name: "all-hands", description: "", invite_only: false }] });
    expect(s.streams[12]?.name).toBe("all-hands");
    expect(s.streams[4]?.name).toBe("engineering");
  });

  it("puts a channel that came back into your list again, keeping the others", () => {
    const back = { stream_id: 12, name: "launch", description: "", is_muted: false, invite_only: false };
    const s = run(init(), { type: "subscriptions", subscriptions: [back] });
    expect(s.subscriptions[12]).toEqual(back);
    expect(s.subscriptions[4]?.name).toBe("engineering");
  });
});

describe("typing", () => {
  it("tracks channel typing, ignores self and expires", () => {
    const start = { type: "typing", op: "start", message_type: "stream", stream_id: 4, topic: "perf", sender: { user_id: 11 } };
    let s = run(init(), events(start, { ...start, sender: { user_id: ME } }));
    expect(s.typing["c:4"]).toEqual({ 11: 16000 });
    expect(s.typing["t:4:perf"]).toEqual({ 11: 16000 });
    expect(run(s, { type: "typingExpire", now: 15999 })).toBe(s);
    const expired = run(s, { type: "typingExpire", now: 16000 });
    expect(expired.typing["c:4"]).toEqual({});
    s = run(s, events({ ...start, op: "stop" }));
    expect(s.typing["c:4"]).toEqual({});
    expect(run(s, events({ type: "typing", op: "start" }))).toBe(s);
  });

  it("keys group dms by the other recipients", () => {
    expect(typingKeys({ type: "typing", message_type: "direct", recipients: [{ user_id: 8 }, { user_id: 13 }, { user_id: 12 }] }, 8)).toEqual(["d:12,13"]);
    expect(typingKeys({ type: "typing", message_type: "direct", recipients: [{ user_id: 8 }] }, 8)).toEqual(["d:8"]);
    expect(typingKeys({ type: "typing", message_type: "direct" }, 8)).toEqual(["d:8"]);
    expect(typingKeys({ type: "typing", message_type: "stream", stream_id: 4 }, 8)).toEqual(["c:4", "t:4:"]);
  });
});

describe("presence, users and status", () => {
  it("merges modern and legacy presence events", () => {
    let s = run(init(), events({ type: "presence", presences: { "12": { active_timestamp: 200 } }, server_timestamp: 210 }));
    expect(s.presences[12]).toEqual({ active_timestamp: 200 });
    expect(s.serverNow).toBe(210);
    s = run(
      s,
      events({
        type: "presence",
        user_id: 13,
        presence: { website: { status: "active", timestamp: 300 }, mobile: { status: "idle", timestamp: 310 } },
      }),
    );
    expect(s.presences[13]).toEqual({ active_timestamp: 300, idle_timestamp: 310 });
    expect(s.serverNow).toBe(210);
    s = run(s, { type: "presences", presences: { "14": { idle_timestamp: 5 } }, serverNow: 400 });
    expect(s.presences[14]).toEqual({ idle_timestamp: 5 });
    expect(s.serverNow).toBe(400);
    expect(run(s, events({ type: "presence" }))).toEqual(s);
  });

  it("classifies presence", () => {
    expect(presenceOf(undefined, 100)).toBe("offline");
    expect(presenceOf({ active_timestamp: 1000 }, 1100)).toBe("active");
    expect(presenceOf({ active_timestamp: 1000 }, 1140)).toBe("offline");
    expect(presenceOf({ active_timestamp: 1000, idle_timestamp: 1100 }, 1200)).toBe("idle");
    expect(presenceOf({ idle_timestamp: 1000 }, 1139)).toBe("idle");
    expect(presenceOf({ idle_timestamp: 1000 }, 1140)).toBe("offline");
  });

  it("adds, updates and deactivates users", () => {
    let s = run(init(), events({ type: "realm_user", op: "add", person: { user_id: 20, full_name: "New", email: "n", is_bot: false } }));
    expect(s.users[20]?.full_name).toBe("New");
    s = run(s, events({ type: "realm_user", op: "update", person: { user_id: 20, full_name: "Renamed" } }));
    expect(s.users[20]).toMatchObject({ full_name: "Renamed", email: "n" });
    s = run(s, events({ type: "realm_user", op: "remove", person: { user_id: 20 } }));
    expect(s.users[20]?.is_active).toBe(false);
    expect(run(s, events({ type: "realm_user", op: "update", person: { user_id: 99, full_name: "x" } })).users[99]).toBeUndefined();
    expect(run(s, events({ type: "realm_user", op: "remove", person: { user_id: 99 } })).users[99]).toBeUndefined();
    expect(run(s, events({ type: "realm_user", op: "update" }))).toBe(s);
  });

  it("merges status updates field by field", () => {
    let s = run(init(), events({ type: "user_status", user_id: 11, emoji_name: "calendar" }));
    expect(s.statuses[11]).toEqual({ status_text: "Busy", emoji_name: "calendar" });
    s = run(s, events({ type: "user_status", user_id: 11, status_text: "" }));
    expect(s.statuses[11]).toEqual({ status_text: "", emoji_name: "calendar" });
  });

  it("replaces realm emoji and ignores unknown events", () => {
    let s = run(init(), events({ type: "realm_emoji", realm_emoji: { a: { name: "cat", source_url: "/c.png" }, b: { name: "gone", source_url: "/g.png", deactivated: true } } }));
    expect(s.realmEmoji).toEqual({ cat: "/c.png" });
    s = run(s, events({ type: "realm_emoji" }));
    expect(s.realmEmoji).toEqual({});
    expect(run(s, events({ type: "heartbeat" }))).toBe(s);
  });
});

describe("a channel you just created", () => {
  const random = { stream_id: 7, name: "random", description: "", is_muted: false, invite_only: false };

  it("counts you as a member though Zulip's add event says 0", () => {
    const s = run(init(), events({ type: "subscription", op: "add", subscriptions: [{ ...random, subscriber_count: 0 }] }));
    expect(s.subscriptions[7]?.subscriber_count).toBe(1);
    expect(s.streams[7]?.subscriber_count).toBe(1);
  });

  it("counts everyone the event lists, without keeping the list", () => {
    const s = run(init(), events({ type: "subscription", op: "add", subscriptions: [{ ...random, subscriber_count: 1, subscribers: [8, 11, 12] }] }));
    expect(s.subscriptions[7]?.subscriber_count).toBe(3);
    expect(s.subscriptions[7]).not.toHaveProperty("subscribers");
  });

  it("keeps a larger count and leaves an unknown count unknown", () => {
    let s = run(init(), events({ type: "subscription", op: "add", subscriptions: [{ ...random, subscriber_count: 40 }] }));
    expect(s.subscriptions[7]?.subscriber_count).toBe(40);
    s = run(s, events({ type: "subscription", op: "add", subscriptions: [{ ...random, stream_id: 9 }] }));
    expect(s.subscriptions[9]?.subscriber_count).toBeUndefined();
  });

  it("then adds the people who join", () => {
    let s = run(init(), events({ type: "subscription", op: "add", subscriptions: [{ ...random, subscriber_count: 0 }] }));
    s = run(s, events({ type: "subscription", op: "peer_add", stream_ids: [7], user_ids: [11] }));
    expect(s.subscriptions[7]?.subscriber_count).toBe(2);
  });
});

describe("message edit policy", () => {
  it("reads the realm's edit settings from register, with no limit when Zulip gives none", () => {
    expect(init().editPolicy).toEqual({ allowed: true, limitSeconds: null });
    expect(init({ realm_message_content_edit_limit_seconds: 600 }).editPolicy).toEqual({ allowed: true, limitSeconds: 600 });
    expect(init({ realm_message_content_edit_limit_seconds: null }).editPolicy).toEqual({ allowed: true, limitSeconds: null });
    expect(init({ realm_allow_message_editing: false }).editPolicy.allowed).toBe(false);
  });

  it("follows realm updates", () => {
    let s = init({ realm_message_content_edit_limit_seconds: 600 });
    s = run(s, events({ type: "realm", op: "update_dict", property: "default", data: { message_content_edit_limit_seconds: null } }));
    expect(s.editPolicy).toEqual({ allowed: true, limitSeconds: null });
    s = run(s, events({ type: "realm", op: "update_dict", property: "default", data: { allow_message_editing: false, message_content_edit_limit_seconds: 3600 } }));
    expect(s.editPolicy).toEqual({ allowed: false, limitSeconds: 3600 });
    s = run(s, events({ type: "realm", op: "update", property: "allow_message_editing", value: true }));
    expect(s.editPolicy.allowed).toBe(true);
    expect(run(s, events({ type: "realm", op: "update", property: "name", value: "x" }))).toBe(s);
  });
});
