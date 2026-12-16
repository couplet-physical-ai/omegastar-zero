//! Notification fan-out shared by comments, mentions, shares, watches and access requests.
//! Recipients are people who can view the page as themselves (no server admin override), never the actor.
//! Each set is decided before the write and counted by one `doc_notification.sent` audit row inside it.
//! Delivery goes through omz-notify after the commit, into each person's `notify.inbox`.

mod message;

use std::collections::HashMap;
use std::mem;

use omz_core::{AppState, Result};
use omz_notify::{Kind as NotifyKind, name_of, send as deliver};
use serde_json::{Map, Value, json};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::{self, Tx, acl};

pub use message::{PageLine, notification};

/// The audit action of every notification batch; its data holds the count and the kinds, never the text.
pub const SENT: &str = "doc_notification.sent";
/// Longest excerpt a notification carries, in characters.
pub const EXCERPT_CHARS: usize = 200;

/// What a docs notification is about.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Kind {
    Mention,
    Comment,
    Reply,
    WatchUpdate,
    Share,
    AccessRequest,
    AccessGranted,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Mention => "mention",
            Self::Comment => "comment",
            Self::Reply => "reply",
            Self::WatchUpdate => "watch_update",
            Self::Share => "share",
            Self::AccessRequest => "access_request",
            Self::AccessGranted => "access_granted",
        }
    }

    /// The omz-notify kind, which decides the person's push switch.
    pub fn notify_kind(self) -> NotifyKind {
        match self {
            Self::Mention => NotifyKind::DocsMention,
            Self::Comment | Self::Reply => NotifyKind::DocsComment,
            Self::WatchUpdate => NotifyKind::DocsWatch,
            Self::Share | Self::AccessGranted => NotifyKind::DocsShare,
            Self::AccessRequest => NotifyKind::DocsAccessRequest,
        }
    }

    /// Comment kinds share one slot per (person, comment), where mention beats reply beats comment.
    fn slot(self) -> (u8, u8) {
        match self {
            Self::Mention => (0, 3),
            Self::Reply => (0, 2),
            Self::Comment => (0, 1),
            Self::WatchUpdate => (1, 0),
            Self::Share => (2, 0),
            Self::AccessRequest => (3, 0),
            Self::AccessGranted => (4, 0),
        }
    }
}

/// One notification to send; [`prepare`] checks that its person can view its page.
#[derive(Clone, Debug, PartialEq)]
pub struct Outgoing {
    pub person_id: Uuid,
    pub kind: Kind,
    pub page_id: Uuid,
    pub comment_id: Option<Uuid>,
    /// Comment text or the mention's context, at most [`EXCERPT_CHARS`].
    pub excerpt: Option<String>,
    /// Kind-specific fields, such as `{"level": "edit", "request_id": …}`.
    pub data: Map<String, Value>,
}

impl Outgoing {
    pub fn new(person_id: Uuid, kind: Kind, page_id: Uuid) -> Self {
        Self {
            person_id,
            kind,
            page_id,
            comment_id: None,
            excerpt: None,
            data: Map::new(),
        }
    }
}

/// The first [`EXCERPT_CHARS`] characters of `text`, or none for blank text.
pub fn excerpt(text: &str) -> Option<String> {
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.chars().take(EXCERPT_CHARS).collect())
}

/// Recipients decided before the write's transaction: each as a reader, and their items.
#[derive(Debug)]
pub struct Prepared {
    readers: HashMap<Uuid, Caller>,
    items: Vec<Outgoing>,
    /// The view check waits for [`insert_in`], after the write that grants the view.
    deferred: bool,
}

impl Prepared {
    /// Keeps the items `keep` accepts, such as only the mentions the write actually added.
    pub fn retain(&mut self, keep: impl Fn(&Outgoing) -> bool) {
        self.items.retain(keep);
    }

    pub fn items(&self) -> &[Outgoing] {
        &self.items
    }
}

/// Pool reads before the write (no writes): drops `exclude`, people People does not list as active and items
/// whose person cannot view the page.
pub async fn prepare(state: &AppState, exclude: &[Uuid], items: Vec<Outgoing>) -> Result<Prepared> {
    let mut plan = prepare_deferred(state, exclude, items).await?;
    let mut conn = state.db()?.pool().acquire().await?;
    let items = mem::take(&mut plan.items);
    plan.items = visible(&mut conn, &plan.readers, items).await?;
    plan.deferred = false;
    Ok(plan)
}

/// [`prepare`] whose view check runs inside [`insert_in`], after the write that grants the view.
pub async fn prepare_deferred(
    state: &AppState,
    exclude: &[Uuid],
    items: Vec<Outgoing>,
) -> Result<Prepared> {
    let items: Vec<Outgoing> = dedupe(
        items
            .into_iter()
            .filter(|item| !exclude.contains(&item.person_id))
            .collect(),
    );
    let mut readers = HashMap::new();
    for person in people(&items) {
        if let Some(reader) = Caller::reader(state, person).await? {
            readers.insert(person, reader);
        }
    }
    let items = items
        .into_iter()
        .filter(|item| readers.contains_key(&item.person_id))
        .collect();
    Ok(Prepared {
        readers,
        items,
        deferred: true,
    })
}

/// Inside the write's transaction, right before its own audit: the deferred view check, then one
/// `doc_notification.sent` row; nothing for an empty plan. Returns what [`announce`] sends after the commit.
pub async fn insert_in(tx: &mut Tx, caller: &Caller, plan: &Prepared) -> Result<Vec<Outgoing>> {
    let items = if plan.deferred {
        visible(tx, &plan.readers, plan.items.clone()).await?
    } else {
        plan.items.clone()
    };
    let Some(first) = items.first() else {
        return Ok(items);
    };
    let mut kinds: Vec<&str> = items.iter().map(|item| item.kind.name()).collect();
    kinds.sort_unstable();
    kinds.dedup();
    let mut data = Map::new();
    data.insert("count".to_owned(), json!(items.len()));
    data.insert("kinds".to_owned(), json!(kinds));
    db::audit(tx, caller, SENT, &format!("page:{}", first.page_id), data).await?;
    Ok(items)
}

/// After the commit: each item goes to its person's inbox, open apps and devices.
pub async fn announce(state: &AppState, by: Uuid, sent: &[Outgoing]) {
    if sent.is_empty() {
        return;
    }
    let who = name_of(state, by).await;
    let lines = page_lines(state, sent).await;
    for item in sent {
        let line = lines.get(&item.page_id).cloned().unwrap_or_default();
        deliver(state, item.person_id, notification(item, by, &who, &line)).await;
    }
}

/// For a caller with no write of its own: [`prepare`], [`insert_in`] in a transaction of its own, then
/// [`announce`]. The caller's own person is never told. Returns how many were sent.
pub async fn send(state: &AppState, caller: &Caller, items: Vec<Outgoing>) -> Result<usize> {
    let plan = prepare(state, &[caller.person_id()], items).await?;
    let mut tx = db::begin(state).await?;
    let sent = insert_in(&mut tx, caller, &plan).await?;
    tx.commit().await?;
    announce(state, caller.person_id(), &sent).await;
    Ok(sent.len())
}

/// One item per (person, comment or page, slot group); a mention replaces a reply, a reply a comment.
fn dedupe(items: Vec<Outgoing>) -> Vec<Outgoing> {
    let mut at: HashMap<(Uuid, Uuid, u8), usize> = HashMap::new();
    let mut out: Vec<Outgoing> = Vec::with_capacity(items.len());
    for item in items {
        let (group, rank) = item.kind.slot();
        let key = (
            item.person_id,
            item.comment_id.unwrap_or(item.page_id),
            group,
        );
        match at.get(&key).and_then(|index| out.get_mut(*index)) {
            Some(kept) if kept.kind.slot().1 < rank => *kept = item,
            Some(_) => {}
            None => {
                at.insert(key, out.len());
                out.push(item);
            }
        }
    }
    out
}

fn people(items: &[Outgoing]) -> Vec<Uuid> {
    let mut ids: Vec<Uuid> = items.iter().map(|item| item.person_id).collect();
    ids.sort_unstable();
    ids.dedup();
    ids
}

/// The items whose person, reading as themselves, can view the page now (not trashed, not hidden).
async fn visible(
    conn: &mut PgConnection,
    readers: &HashMap<Uuid, Caller>,
    items: Vec<Outgoing>,
) -> Result<Vec<Outgoing>> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(reader) = readers.get(&item.person_id) else {
            continue;
        };
        match acl::page_on(&mut *conn, reader, item.page_id).await {
            Ok(_) => out.push(item),
            Err(omz_core::Error::NotFound { .. }) => {}
            Err(error) => return Err(error),
        }
    }
    Ok(out)
}

/// Each page's title and space key, for the notification text and link.
async fn page_lines(state: &AppState, sent: &[Outgoing]) -> HashMap<Uuid, PageLine> {
    let mut ids: Vec<Uuid> = sent.iter().map(|item| item.page_id).collect();
    ids.sort_unstable();
    ids.dedup();
    let Ok(db) = state.db() else {
        return HashMap::new();
    };
    let rows: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT p.id, p.title, s.key FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.id = ANY($1)",
    )
    .bind(&ids)
    .fetch_all(db.pool())
    .await
    .unwrap_or_default();
    rows.into_iter()
        .map(|(id, title, space_key)| (id, PageLine { title, space_key }))
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use uuid::Uuid;

    use super::{EXCERPT_CHARS, Kind, Outgoing, dedupe, excerpt, people};
    use omz_notify::model::Preferences;
    use omz_notify::{Category, Kind as NotifyKind};

    const ALL: [Kind; 7] = [
        Kind::Mention,
        Kind::Comment,
        Kind::Reply,
        Kind::WatchUpdate,
        Kind::Share,
        Kind::AccessRequest,
        Kind::AccessGranted,
    ];

    #[test]
    fn every_kind_has_its_name_and_its_inbox_kind() {
        let want = [
            ("mention", NotifyKind::DocsMention, "docs.mention"),
            ("comment", NotifyKind::DocsComment, "docs.comment"),
            ("reply", NotifyKind::DocsComment, "docs.comment"),
            ("watch_update", NotifyKind::DocsWatch, "docs.watch"),
            ("share", NotifyKind::DocsShare, "docs.share"),
            (
                "access_request",
                NotifyKind::DocsAccessRequest,
                "docs.access_request",
            ),
            ("access_granted", NotifyKind::DocsShare, "docs.share"),
        ];
        for (kind, (name, inbox, wire)) in ALL.into_iter().zip(want) {
            assert_eq!(kind.name(), name);
            assert_eq!(kind.notify_kind(), inbox, "{name}");
            assert_eq!(kind.notify_kind().as_str(), wire, "{name}");
            assert_eq!(kind.notify_kind().category(), Category::Generic, "{name}");
            assert!(Preferences::default().allows(kind.notify_kind()));
            let off = Preferences {
                docs: false,
                ..Preferences::default()
            };
            assert!(!off.allows(kind.notify_kind()), "{name}");
        }
    }

    fn item(person: u128, kind: Kind, comment: Option<u128>) -> Outgoing {
        Outgoing {
            comment_id: comment.map(Uuid::from_u128),
            ..Outgoing::new(Uuid::from_u128(person), kind, Uuid::from_u128(9))
        }
    }

    #[test]
    fn equal_kinds_keep_the_first() {
        let mut first = item(3, Kind::Share, None);
        first.data.insert("level".to_owned(), json!("view"));
        let mut second = item(3, Kind::Share, None);
        second.data.insert("level".to_owned(), json!("edit"));
        let kept = dedupe(vec![first, second]);
        assert_eq!(kept.len(), 1);
        assert_eq!(
            kept.first().map(|o| o.data["level"].clone()),
            Some(json!("view"))
        );
    }

    #[test]
    fn one_comment_tells_each_person_once_with_the_strongest_kind() {
        let items = vec![
            item(1, Kind::Comment, Some(5)),
            item(1, Kind::Reply, Some(5)),
            item(1, Kind::Mention, Some(5)),
            item(1, Kind::Reply, Some(5)),
            item(2, Kind::Reply, Some(5)),
            item(2, Kind::Comment, Some(5)),
            item(2, Kind::Reply, Some(6)),
            item(3, Kind::Share, None),
            item(3, Kind::WatchUpdate, None),
            item(3, Kind::Share, None),
            item(3, Kind::AccessRequest, None),
            item(3, Kind::AccessGranted, None),
        ];
        let kept: Vec<(u128, Kind)> = dedupe(items)
            .into_iter()
            .map(|o| (o.person_id.as_u128(), o.kind))
            .collect();
        assert_eq!(
            kept,
            vec![
                (1, Kind::Mention),
                (2, Kind::Reply),
                (2, Kind::Reply),
                (3, Kind::Share),
                (3, Kind::WatchUpdate),
                (3, Kind::AccessRequest),
                (3, Kind::AccessGranted),
            ]
        );
    }

    #[test]
    fn excerpts_are_trimmed_and_cut_at_the_limit() {
        assert_eq!(excerpt("  \n "), None);
        assert_eq!(excerpt(" hi "), Some("hi".to_owned()));
        let long = "é".repeat(EXCERPT_CHARS + 5);
        assert_eq!(excerpt(&long).unwrap().chars().count(), EXCERPT_CHARS);
        let exact = "x".repeat(EXCERPT_CHARS);
        assert_eq!(excerpt(&exact), Some(exact.clone()));
    }

    #[test]
    fn people_are_listed_once_in_id_order() {
        let items = vec![
            item(3, Kind::Share, None),
            item(1, Kind::Share, None),
            item(3, Kind::Mention, None),
        ];
        assert_eq!(people(&items), vec![Uuid::from_u128(1), Uuid::from_u128(3)]);
        let new = Outgoing::new(Uuid::from_u128(1), Kind::Share, Uuid::from_u128(2));
        assert_eq!(new.data, json!({}).as_object().cloned().unwrap());
        assert_eq!(new.excerpt, None);
    }
}
