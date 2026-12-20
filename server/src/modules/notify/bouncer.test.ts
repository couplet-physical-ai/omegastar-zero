// Unit tests for bouncer behavior.

import { describe, expect, test } from "bun:test";

import { jsonText, parseJson } from "../../core/index.ts";
import { authority, type Message, type Parsed, parse } from "./bouncer.ts";
import { Kind, newNotification, type Notification } from "./model.ts";

function stream(subtitle: string, topic: string, extra: Record<string, unknown>): unknown {
  const zulip: Record<string, unknown> = {
    realm_url: "https://203.0.113.7:7443",
    realm_name: "Team",
    user_id: 10,
    sender_id: 11,
    sender_email: "user11@chat.omz.invalid",
    recipient_type: "stream",
    stream: "product",
    stream_id: 12,
    topic,
    message_ids: [345],
  };
  Object.assign(zulip, extra);
  return {
    alert: { title: `#product > ${topic}`, subtitle, body: "short" },
    sound: "default",
    badge: 0,
    custom: { zulip },
  };
}

function gcm(): unknown {
  return { sender_full_name: "Mara Okafor", content: "Roadmap draft is up in Docs", event: "message" };
}

function message(parsed: Parsed): Message {
  if (parsed.type !== "message") {
    throw new Error(`not a message: ${JSON.stringify(parsed)}`);
  }
  return parsed.message;
}

function direct(pmUsers: string | null, title: string): unknown {
  const zulip: Record<string, unknown> = {
    user_id: 10,
    sender_id: 11,
    sender_email: "mara@example.com",
    recipient_type: "private",
    message_ids: [77],
  };
  if (pmUsers !== null) {
    zulip.pm_users = pmUsers;
  }
  return { alert: { title, subtitle: "", body: "hi" }, custom: { zulip } };
}

describe("bouncer", () => {
  test("the_proxy_bypass_is_the_host_and_port", () => {
    expect(authority("http://host.containers.internal:7445")).toBe("host.containers.internal:7445");
    expect(authority("http://192.0.2.5:7445/base")).toBe("192.0.2.5:7445");
    expect(authority("bouncer:9")).toBe("bouncer:9");
  });

  test("a_stream_mention_points_at_the_topic", () => {
    const parsed = message(parse(stream("Mara Okafor mentioned you:", "Q1 roadmap", {}), gcm()));
    const expected: Notification = {
      ...newNotification(
        Kind.ChatMention,
        "Mara Okafor",
        "Roadmap draft is up in Docs",
        "/chat/channel/12/topic/Q1%20roadmap",
      ),
      subtitle: "#product > Q1 roadmap",
      thread: "chat:stream:12:Q1 roadmap",
      chat: { type: "stream", stream_id: 12n, topic: "Q1 roadmap" },
      data: { message_id: 345n, sender_id: 11n },
    };
    expect(parsed.notification).toStrictEqual(expected);
    expect(parsed.sender_id).toBe(11n);
  });

  test("other_stream_pushes_are_followed_topics_unless_a_group_is_mentioned", () => {
    const followed = message(parse(stream("Mara Okafor:", "a/b & c?", {}), gcm()));
    expect(followed.notification.kind).toBe(Kind.ChatFollowed);
    expect(followed.notification.url).toBe("/chat/channel/12/topic/a%2Fb%20%26%20c%3F");
    const group = { mentioned_user_group_id: 4, mentioned_user_group_name: "design" };
    const mentioned = message(parse(stream("Mara Okafor mentioned @design:", "x", group), gcm()));
    expect(mentioned.notification.kind).toBe(Kind.ChatMention);
    const grouped = message(parse(stream("Mara Okafor:", "x", group), gcm()));
    expect(grouped.notification.kind).toBe(Kind.ChatMention);
    const kept = message(parse(stream("Mara Okafor:", "it's (done)! ~*-_.", {}), gcm()));
    expect(kept.notification.url).toBe("/chat/channel/12/topic/it's%20(done)!%20~*-_.");
  });

  test("a_direct_message_names_the_other_people", () => {
    const one = message(parse(direct(null, "Mara Okafor"), gcm()));
    const expected: Notification = {
      ...newNotification(Kind.ChatDirect, "Mara Okafor", "Roadmap draft is up in Docs", "/chat/dm/11"),
      thread: "chat:dm:11",
      chat: { type: "private", recipients: ["mara@example.com"], user_ids: [11n] },
      data: { message_id: 77n, sender_id: 11n },
    };
    expect(one.notification).toStrictEqual(expected);
    const group = message(parse(direct("13,10,11", "Ada, Mara Okafor, Tomas"), gcm()));
    expect(group.notification.url).toBe("/chat/dm/11,13");
    expect(group.notification.thread).toBe("chat:dm:11,13");
    expect(group.notification.subtitle).toBe("Ada, Mara Okafor, Tomas");
    const chat = group.notification.chat;
    if (chat?.type !== "private") {
      throw new Error("not private");
    }
    expect(chat.user_ids).toStrictEqual([11n, 13n]);
  });

  test("without_the_fcm_payload_the_apns_alert_is_used", () => {
    const onlyApns = message(parse(direct(null, "Mara Okafor"), null));
    expect(onlyApns.notification.title).toBe("Mara Okafor");
    expect(onlyApns.notification.body).toBe("hi");
  });

  test("removals_list_the_read_messages_and_the_rest_is_unknown", () => {
    const remove = { badge: 0, custom: { zulip: { event: "remove", zulip_message_ids: "3, 4,x" } } };
    expect(parse(remove, null)).toStrictEqual({ type: "read", ids: [3n, 4n] });
    const noSender = { custom: { zulip: { recipient_type: "private", message_ids: [1] } } };
    const noMessage = { custom: { zulip: { recipient_type: "private", sender_id: 1 } } };
    const oddKind = { custom: { zulip: { recipient_type: "channel", sender_id: 1, message_ids: [1] } } };
    for (const apns of [{}, noSender, noMessage, oddKind]) {
      expect([apns, parse(apns, gcm())]).toStrictEqual([apns, { type: "unknown" }]);
    }
  });

  // Beyond the Rust inline tests.

  test("ids_must_be_json_integers_as_value_as_i64_reads_them", () => {
    expect(parse(payload("11"), null).type).toBe("message");
    for (const sender of ["11.0", "1.1e1", "9223372036854775808", '"11"']) {
      expect([sender, parse(payload(sender), null)]).toStrictEqual([sender, { type: "unknown" }]);
    }
    expect(message(parse(payload("-9223372036854775808"), null)).sender_id).toBe(-(2n ** 63n));
  });

  test("ids_past_2_53_stay_exact_in_the_notification", () => {
    const big = "9007199254740993";
    const apns = parseJson(
      `{"alert":{"title":"#ops > x","subtitle":"","body":"b"},"custom":{"zulip":{"recipient_type":"stream",` +
        `"sender_id":${big},"stream":"ops","stream_id":9223372036854775807,"topic":"x","message_ids":[${big}]}}}`,
    );
    const parsed = message(parse(apns, null));
    expect(parsed.sender_id).toBe(9_007_199_254_740_993n);
    expect(parsed.notification.url).toBe("/chat/channel/9223372036854775807/topic/x");
    expect(parsed.notification.thread).toBe("chat:stream:9223372036854775807:x");
    expect(parsed.notification.chat).toStrictEqual({ type: "stream", stream_id: 9_223_372_036_854_775_807n, topic: "x" });
    expect(jsonText(parsed.notification.data)).toBe(`{"message_id":${big},"sender_id":${big}}`);
    const dm = parseJson(
      `{"alert":{"title":"t","subtitle":"","body":"b"},"custom":{"zulip":{"recipient_type":"private",` +
        `"user_id":9007199254740995,"sender_id":${big},"pm_users":"9007199254740995,${big},9007199254740994",` +
        `"sender_email":"m@example.com","message_ids":[1]}}}`,
    );
    const toPeers = message(parse(dm, null)).notification;
    expect(toPeers.url).toBe("/chat/dm/9007199254740993,9007199254740994");
    expect(toPeers.chat).toStrictEqual({
      type: "private",
      recipients: ["m@example.com"],
      user_ids: [9_007_199_254_740_993n, 9_007_199_254_740_994n],
    });
    const remove = { custom: { zulip: { event: "remove", zulip_message_ids: `${big},9223372036854775807` } } };
    expect(parse(remove, null)).toStrictEqual({ type: "read", ids: [9_007_199_254_740_993n, 9_223_372_036_854_775_807n] });
  });
});

/** A direct message push from sender `sender`, written as JSON text and read as serde_json reads it. */
function payload(sender: string): unknown {
  return parseJson(`{"custom":{"zulip":{"recipient_type":"private","sender_id":${sender},"message_ids":[5]}}}`);
}
