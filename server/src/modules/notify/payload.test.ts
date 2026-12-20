// Checks captured payload bytes from v0.2.5.

import { describe, expect, test } from "bun:test";

import { NIL_UUID, uuidFromU128 } from "../../core/index.ts";
import { serdeJson } from "./apns.ts";
import { Category, Kind, newNotification, type Notification } from "./model.ts";
import { apnsPayload, truncate } from "./payload.ts";

describe("payload", () => {
  test("a_mention_matches_the_app_contract_exactly", () => {
    const id = uuidFromU128(0x0193_0000_0000_7000_8000_0000_0000_0001n);
    const notification: Notification = {
      ...newNotification(Kind.ChatMention, "Mara Okafor", "Roadmap draft is up in Docs", "/chat/channel/12/topic/Q1%20roadmap"),
      subtitle: "#product > Q1 roadmap",
      thread: "chat:stream:12:Q1 roadmap",
      chat: { type: "stream", stream_id: 12n, topic: "Q1 roadmap" },
    };
    const expected = {
      aps: {
        alert: { title: "Mara Okafor", subtitle: "#product > Q1 roadmap", body: "Roadmap draft is up in Docs" },
        sound: "default",
        badge: 3,
        "thread-id": "chat:stream:12:Q1 roadmap",
        category: "CHAT_MESSAGE",
        "mutable-content": 1,
      },
      omz: {
        id,
        kind: "chat.mention",
        url: "/chat/channel/12/topic/Q1%20roadmap",
        chat: { type: "stream", stream_id: 12n, topic: "Q1 roadmap" },
      },
    };
    expect(apnsPayload(id, notification, 3)).toStrictEqual(expected);
  });

  test("a_connection_request_carries_its_data_and_category", () => {
    const notification: Notification = {
      ...newNotification(Kind.ConnectionRequest, "Access request", "Mara asks", "/connections"),
      subtitle: "",
      data: { request_id: "r1" },
    };
    const payload = apnsPayload(NIL_UUID, notification, 0);
    expect(payload.aps).toStrictEqual({
      alert: { title: "Access request", body: "Mara asks" },
      sound: "default",
      badge: 0,
      category: "CONNECTION_REQUEST",
      "mutable-content": 1,
    });
    expect(payload.omz.data).toStrictEqual({ request_id: "r1" });
    expect("chat" in payload.omz).toBe(false);
  });

  test("an_explicit_category_wins_and_empty_data_is_left_out", () => {
    const notification: Notification = {
      ...newNotification(Kind.AccessRole, "Role", "You are an editor", "/access"),
      category: Category.ChatMessage,
      data: {},
    };
    const payload = apnsPayload(NIL_UUID, notification, 1);
    expect(payload.aps.category).toBe("CHAT_MESSAGE");
    expect("data" in payload.omz).toBe(false);
    expect("thread-id" in payload.aps).toBe(false);
  });

  test("long_bodies_are_cut_on_a_character_boundary", () => {
    expect(truncate("short", 5)).toBe("short");
    expect(truncate("ab cdef", 3)).toBe("ab…");
    expect(truncate("ééééé", 2)).toBe("éé…");
    const long = "x".repeat(1000);
    const notification = newNotification(Kind.DocsComment, "t", long, "/docs");
    const body = (apnsPayload(NIL_UUID, notification, 0).aps.alert as { body: string }).body;
    expect([...body].length).toBe(401);
  });

  // Beyond the Rust inline tests.

  test("characters_past_the_bmp_count_once_and_only_rusts_white_space_is_trimmed", () => {
    expect(truncate("😀😀😀", 2)).toBe("😀😀…");
    // Documented difference: built-in trimEnd keeps U+0085 and strips U+FEFF; Rust's White_Space did the opposite.
    expect(truncate("a\u0085 b", 2)).toBe("a\u0085…");
    expect(truncate("a\ufeffb", 2)).toBe("a…");
  });

  test("payloads_go_out_byte_for_byte_as_v0_2_5_sent_them", () => {
    // `chat-direct` and `connections-request` as captured from a v0.2.5 server at a mock of Apple's gateway.
    const direct: Notification = {
      ...newNotification(
        Kind.ChatDirect,
        "Mara Okafor",
        "Are you around later? I'd like to go over the release checklist before Friday.",
        "/chat/dm/10",
      ),
      thread: "chat:dm:10",
      chat: { type: "private", recipients: ["user10@chat.omz.invalid"], user_ids: [10n] },
      data: { message_id: 50n, sender_id: 10n },
    };
    expect(serdeJson(apnsPayload("01a25e4f-91ba-74eb-81bf-c92ad797daf7", direct, 7))).toBe(
      '{"aps":{"alert":{"body":"Are you around later? I\'d like to go over the release checklist before Friday.",' +
        '"title":"Mara Okafor"},"badge":7,"category":"CHAT_MESSAGE","mutable-content":1,"sound":"default",' +
        '"thread-id":"chat:dm:10"},"omz":{"chat":{"recipients":["user10@chat.omz.invalid"],"type":"private",' +
        '"user_ids":[10]},"data":{"message_id":50,"sender_id":10},"id":"01a25e4f-91ba-74eb-81bf-c92ad797daf7",' +
        '"kind":"chat.direct","url":"/chat/dm/10"}}',
    );
    const request: Notification = {
      ...newNotification(
        Kind.ConnectionRequest,
        "Mara Okafor asks for access",
        "I need the status checks for the on-call dashboard.",
        "/connections",
      ),
      subtitle: "Status page · read access",
      thread: "connections:status-page",
      data: { request_id: "01a25e48-4caa-73f2-8b54-b9965f989dc0", connection: "status-page", level: "read" },
    };
    expect(serdeJson(apnsPayload("01a25e48-4cca-73c1-9862-eeb3eafb22ed", request, 4))).toBe(
      '{"aps":{"alert":{"body":"I need the status checks for the on-call dashboard.","subtitle":"Status page · read access",' +
        '"title":"Mara Okafor asks for access"},"badge":4,"category":"CONNECTION_REQUEST","mutable-content":1,' +
        '"sound":"default","thread-id":"connections:status-page"},"omz":{"data":{"connection":"status-page",' +
        '"level":"read","request_id":"01a25e48-4caa-73f2-8b54-b9965f989dc0"},"id":"01a25e48-4cca-73c1-9862-eeb3eafb22ed",' +
        '"kind":"connections.request","url":"/connections"}}',
    );
  });
});
