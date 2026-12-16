//! Who hears about a comment: people it newly mentions,
//! the thread's earlier participants on a reply and the page's watchers on a new comment.
//! Decided before the comment's transaction; never the caller.

use omz_core::{AppState, Result};
use serde_json::json;
use uuid::Uuid;

use crate::caller::Caller;
use crate::m3::notify::{self, Kind, Outgoing, Prepared};
use crate::m3::watch;

pub(super) struct Fanout<'a> {
    pub(super) page: Uuid,
    pub(super) comment: Uuid,
    pub(super) thread: Uuid,
    pub(super) text: &'a str,
    /// Every person the body names by id; the write keeps those it newly mentions.
    pub(super) mentioned: &'a [Uuid],
    /// A reply: the thread's earlier participants hear about it. A new thread: the page's watchers do.
    pub(super) reply: bool,
}

/// The plan for a new comment.
pub(super) async fn plan(state: &AppState, caller: &Caller, fan: &Fanout<'_>) -> Result<Prepared> {
    let mut out = outgoing(fan, fan.mentioned, Kind::Mention);
    if fan.reply {
        out.extend(outgoing(
            fan,
            &participants(state, fan.thread, fan.comment).await?,
            Kind::Reply,
        ));
    } else {
        out.extend(outgoing(
            fan,
            &watch::page_watchers(state, fan.page).await?,
            Kind::Comment,
        ));
    }
    notify::prepare(state, &[caller.person_id()], out).await
}

/// The plan for an edit: mentions only.
pub(super) async fn mentions_only(
    state: &AppState,
    caller: &Caller,
    fan: &Fanout<'_>,
) -> Result<Prepared> {
    notify::prepare(
        state,
        &[caller.person_id()],
        outgoing(fan, fan.mentioned, Kind::Mention),
    )
    .await
}

fn outgoing(fan: &Fanout<'_>, people: &[Uuid], kind: Kind) -> Vec<Outgoing> {
    let excerpt = notify::excerpt(fan.text);
    people
        .iter()
        .map(|person| {
            let mut item = Outgoing::new(*person, kind, fan.page);
            item.comment_id = Some(fan.comment);
            item.excerpt.clone_from(&excerpt);
            item.data.insert("thread_id".to_owned(), json!(fan.thread));
            item
        })
        .collect()
}

/// The thread root's author and everyone who replied before `comment`.
async fn participants(state: &AppState, thread: Uuid, comment: Uuid) -> Result<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT author_id FROM omz.docs_comments \
         WHERE thread_id = $1 AND id <> $2 AND author_id IS NOT NULL ORDER BY author_id",
    )
    .bind(thread)
    .bind(comment)
    .fetch_all(state.db()?.pool())
    .await?)
}
