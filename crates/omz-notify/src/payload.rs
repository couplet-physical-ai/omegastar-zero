use serde_json::{Map, Value, json};
use uuid::Uuid;

use crate::model::Notification;

/// Longest banner body in characters; APNs refuses payloads over 4 KB.
const BODY_LIMIT: usize = 400;

/// The APNs payload for inbox item `id`, in the shape the app parses: Apple's `aps` plus our `omz`.
pub(crate) fn apns_payload(id: Uuid, notification: &Notification, badge: i64) -> Value {
    let mut alert = Map::new();
    alert.insert("title".into(), notification.title.clone().into());
    if let Some(subtitle) = notification.subtitle.as_ref().filter(|s| !s.is_empty()) {
        alert.insert("subtitle".into(), subtitle.clone().into());
    }
    alert.insert(
        "body".into(),
        truncate(&notification.body, BODY_LIMIT).into(),
    );
    let category = notification
        .category
        .unwrap_or_else(|| notification.kind.category());
    let mut aps = Map::new();
    aps.insert("alert".into(), alert.into());
    aps.insert("sound".into(), "default".into());
    aps.insert("badge".into(), badge.into());
    if let Some(thread) = &notification.thread {
        aps.insert("thread-id".into(), thread.clone().into());
    }
    aps.insert("category".into(), json!(category));
    aps.insert("mutable-content".into(), 1.into());
    let mut omz = Map::new();
    omz.insert("id".into(), id.to_string().into());
    omz.insert("kind".into(), notification.kind.as_str().into());
    omz.insert("url".into(), notification.url.clone().into());
    if let Some(chat) = &notification.chat {
        omz.insert("chat".into(), json!(chat));
    }
    if notification
        .data
        .as_object()
        .is_some_and(|data| !data.is_empty())
    {
        omz.insert("data".into(), notification.data.clone());
    }
    json!({"aps": aps, "omz": omz})
}

/// `text` cut to `limit` characters, ending in an ellipsis when cut.
pub(crate) fn truncate(text: &str, limit: usize) -> String {
    match text.char_indices().nth(limit) {
        Some((end, _)) => {
            let kept = text.get(..end).unwrap_or(text).trim_end();
            format!("{kept}…")
        }
        None => text.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::{apns_payload, truncate};
    use crate::model::{Category, ChatTarget, Kind, Notification};

    #[test]
    fn a_mention_matches_the_app_contract_exactly() {
        let id = Uuid::from_u128(0x0193_0000_0000_7000_8000_0000_0000_0001);
        let notification = Notification {
            subtitle: Some("#product > Q1 roadmap".into()),
            thread: Some("chat:stream:12:Q1 roadmap".into()),
            chat: Some(ChatTarget::Stream {
                stream_id: 12,
                topic: "Q1 roadmap".into(),
            }),
            ..Notification::new(
                Kind::ChatMention,
                "Mara Okafor",
                "Roadmap draft is up in Docs",
                "/chat/channel/12/topic/Q1%20roadmap",
            )
        };
        let expected = json!({
            "aps": {
                "alert": {"title": "Mara Okafor", "subtitle": "#product > Q1 roadmap", "body": "Roadmap draft is up in Docs"},
                "sound": "default", "badge": 3, "thread-id": "chat:stream:12:Q1 roadmap",
                "category": "CHAT_MESSAGE", "mutable-content": 1
            },
            "omz": {
                "id": id.to_string(), "kind": "chat.mention", "url": "/chat/channel/12/topic/Q1%20roadmap",
                "chat": {"type": "stream", "stream_id": 12, "topic": "Q1 roadmap"}
            }
        });
        assert_eq!(apns_payload(id, &notification, 3), expected);
    }

    #[test]
    fn a_connection_request_carries_its_data_and_category() {
        let id = Uuid::nil();
        let notification = Notification {
            subtitle: Some(String::new()),
            data: json!({"request_id": "r1"}),
            ..Notification::new(
                Kind::ConnectionRequest,
                "Access request",
                "Mara asks",
                "/connections",
            )
        };
        let payload = apns_payload(id, &notification, 0);
        assert_eq!(
            payload["aps"],
            json!({
                "alert": {"title": "Access request", "body": "Mara asks"},
                "sound": "default", "badge": 0, "category": "CONNECTION_REQUEST", "mutable-content": 1
            })
        );
        assert_eq!(payload["omz"]["data"], json!({"request_id": "r1"}));
        assert!(payload["omz"].get("chat").is_none());
    }

    #[test]
    fn an_explicit_category_wins_and_empty_data_is_left_out() {
        let notification = Notification {
            category: Some(Category::ChatMessage),
            data: json!({}),
            ..Notification::new(Kind::AccessRole, "Role", "You are an editor", "/access")
        };
        let payload = apns_payload(Uuid::nil(), &notification, 1);
        assert_eq!(payload["aps"]["category"], "CHAT_MESSAGE");
        assert!(payload["omz"].get("data").is_none());
        assert!(payload["aps"].get("thread-id").is_none());
    }

    #[test]
    fn long_bodies_are_cut_on_a_character_boundary() {
        assert_eq!(truncate("short", 5), "short");
        assert_eq!(truncate("ab cdef", 3), "ab…");
        assert_eq!(truncate("ééééé", 2), "éé…");
        let long = "x".repeat(1000);
        let notification = Notification::new(Kind::DocsComment, "t", long, "/docs");
        let body = apns_payload(Uuid::nil(), &notification, 0)["aps"]["alert"]["body"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(body.chars().count(), 401);
    }
}
