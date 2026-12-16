//! The words and link of one docs notification.

use omz_notify::Notification;
use serde_json::Value;
use uuid::Uuid;

use super::{Kind, Outgoing};

/// What a notification says about its page.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PageLine {
    pub title: String,
    pub space_key: String,
}

/// The notification `item` becomes, caused by `by` whose name is `who`.
pub fn notification(item: &Outgoing, by: Uuid, who: &str, page: &PageLine) -> Notification {
    let title = if page.title.trim().is_empty() {
        "Untitled"
    } else {
        page.title.trim()
    };
    let level = item
        .data
        .get("level")
        .and_then(Value::as_str)
        .unwrap_or("view");
    let heading = match item.kind {
        Kind::Mention if item.comment_id.is_some() => {
            format!("{who} mentioned you in a comment on {title}")
        }
        Kind::Mention => format!("{who} mentioned you in {title}"),
        Kind::Comment => format!("{who} commented on {title}"),
        Kind::Reply => format!("{who} replied on {title}"),
        Kind::WatchUpdate => format!("{who} edited {title}"),
        Kind::Share => format!("{who} shared {title} with you"),
        Kind::AccessRequest => format!("{who} asks for {level} access to {title}"),
        Kind::AccessGranted => format!("{who} gave you {level} access to {title}"),
    };
    let mut data = item.data.clone();
    data.insert(
        "page_id".to_owned(),
        Value::String(item.page_id.to_string()),
    );
    data.insert(
        "space_key".to_owned(),
        Value::String(page.space_key.clone()),
    );
    data.insert(
        "docs_kind".to_owned(),
        Value::String(item.kind.name().to_owned()),
    );
    if let Some(comment) = item.comment_id {
        data.insert("comment_id".to_owned(), Value::String(comment.to_string()));
    }
    Notification {
        actor: Some(by),
        thread: Some(format!("docs:{}", item.page_id)),
        data: Value::Object(data),
        ..Notification::new(
            item.kind.notify_kind(),
            heading,
            item.excerpt.clone().unwrap_or_else(|| title.to_owned()),
            format!("/docs/pages/{}", item.page_id),
        )
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::{PageLine, notification};
    use crate::m3::notify::{Kind, Outgoing};

    const PAGE: Uuid = Uuid::from_u128(0x10);
    const BY: Uuid = Uuid::from_u128(0x20);

    fn line(title: &str) -> PageLine {
        PageLine {
            title: title.to_owned(),
            space_key: "ENG".to_owned(),
        }
    }

    fn heading(kind: Kind, comment: Option<Uuid>, level: Option<&str>) -> String {
        let mut item = Outgoing::new(Uuid::from_u128(1), kind, PAGE);
        item.comment_id = comment;
        if let Some(level) = level {
            item.data.insert("level".to_owned(), json!(level));
        }
        notification(&item, BY, "Ada", &line(" Plan ")).title
    }

    #[test]
    fn each_kind_says_who_did_what_on_which_page() {
        const ON: Option<Uuid> = Some(Uuid::from_u128(3));
        const OFF: Option<Uuid> = None;
        let cases = [
            (
                Kind::Mention,
                ON,
                None,
                "Ada mentioned you in a comment on Plan",
            ),
            (Kind::Mention, OFF, None, "Ada mentioned you in Plan"),
            (Kind::Comment, ON, None, "Ada commented on Plan"),
            (Kind::Reply, ON, None, "Ada replied on Plan"),
            (Kind::WatchUpdate, OFF, None, "Ada edited Plan"),
            (Kind::Share, OFF, None, "Ada shared Plan with you"),
            (
                Kind::AccessRequest,
                OFF,
                Some("edit"),
                "Ada asks for edit access to Plan",
            ),
            (
                Kind::AccessRequest,
                OFF,
                None,
                "Ada asks for view access to Plan",
            ),
            (
                Kind::AccessGranted,
                OFF,
                Some("comment"),
                "Ada gave you comment access to Plan",
            ),
        ];
        for (kind, comment, level, want) in cases {
            assert_eq!(heading(kind, comment, level), want);
        }
    }

    #[test]
    fn the_notification_links_the_page_and_carries_its_ids() {
        let mut item = Outgoing::new(Uuid::from_u128(1), Kind::Mention, PAGE);
        item.comment_id = Some(Uuid::from_u128(3));
        item.excerpt = Some("look".to_owned());
        item.data.insert("thread_id".to_owned(), json!("t"));
        let note = notification(&item, BY, "Ada", &line("Plan"));
        assert_eq!(note.kind, omz_notify::Kind::DocsMention);
        assert_eq!(note.body, "look");
        assert_eq!(note.url, format!("/docs/pages/{PAGE}"));
        assert_eq!(note.actor, Some(BY));
        assert_eq!(note.thread, Some(format!("docs:{PAGE}")));
        assert_eq!(
            note.data,
            json!({"page_id": PAGE, "space_key": "ENG", "docs_kind": "mention",
                   "comment_id": Uuid::from_u128(3), "thread_id": "t"})
        );
        let plain = Outgoing::new(Uuid::from_u128(1), Kind::Share, PAGE);
        let note = notification(&plain, BY, "Ada", &line("  "));
        assert_eq!(note.title, "Ada shared Untitled with you");
        assert_eq!(note.body, "Untitled");
        assert_eq!(note.data.get("comment_id"), None::<&Value>);
    }
}
