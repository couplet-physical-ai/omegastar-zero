//! The comment writes. Each holds its page row and access lists in its transaction, so a level the access check
//! decided holds until commit, and stores its notifications' audit row before its own.

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use serde_json::{Map, Value, json};
use uuid::Uuid;

use super::body::{self, Body, parse};
use super::fanout::{self, Fanout};
use super::{Comment, CommentKind, NewComment, comment_not_found, hidden};
use crate::caller::{Caller, Level};
use crate::db::acl::{self, PageAccess};
use crate::db::{self, Tx};
use crate::error::id_taken;
use crate::events;
use crate::m3::{anchors, comment_reads, mentions, notify};

/// A stored comment as the writes need it, and the caller's access to its page.
#[derive(Debug)]
pub struct Located {
    pub page_id: Uuid,
    pub thread_id: Uuid,
    pub parent_id: Option<Uuid>,
    pub author_id: Option<Uuid>,
    pub access: PageAccess,
}

/// Comment `id` with the caller's access to its page; unknown, deleted or on a page hidden from the caller: 404.
pub async fn locate(state: &AppState, caller: &Caller, id: Uuid) -> Result<Located> {
    let row: Option<(Uuid, Uuid, Option<Uuid>, Option<Uuid>)> = sqlx::query_as(
        "SELECT page_id, thread_id, parent_id, author_id FROM omz.docs_comments \
         WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?;
    let (page_id, thread_id, parent_id, author_id) = row.ok_or_else(comment_not_found)?;
    let access = acl::page(state, caller, page_id).await.map_err(hidden)?;
    Ok(Located {
        page_id,
        thread_id,
        parent_id,
        author_id,
        access,
    })
}

fn bad(message: &str) -> Error {
    Error::BadRequest {
        code: "bad_request",
        message: message.to_owned(),
    }
}

fn author_only() -> Error {
    Error::Domain {
        status: StatusCode::FORBIDDEN,
        code: "docs_comment_author_only",
        message: "only the comment's author can change it".to_owned(),
        hint: "Reply in the thread instead; a page admin may delete it.",
    }
}

/// Where a new comment goes: its thread, kind, stored anchor and whether it replies.
struct Place {
    thread: Uuid,
    kind: CommentKind,
    anchor: Option<Value>,
    reply: bool,
}

async fn place(state: &AppState, page: Uuid, id: Uuid, input: &NewComment) -> Result<Place> {
    if let Some(parent) = input.parent_id {
        if input.anchor.is_some() {
            return Err(bad("a reply takes its thread's anchor; send no anchor"));
        }
        let found: Option<(Uuid, String)> = sqlx::query_as(
            "SELECT t.id, t.kind FROM omz.docs_comments c JOIN omz.docs_comments t ON t.id = c.thread_id \
             WHERE c.id = $1 AND c.page_id = $2",
        )
        .bind(parent)
        .bind(page)
        .fetch_optional(state.db()?.pool())
        .await?;
        let (thread, kind) = found.ok_or_else(comment_not_found)?;
        let kind = if kind == "inline" {
            CommentKind::Inline
        } else {
            CommentKind::Page
        };
        return Ok(Place {
            thread,
            kind,
            anchor: None,
            reply: true,
        });
    }
    let kind = input.kind.unwrap_or(if input.anchor.is_some() {
        CommentKind::Inline
    } else {
        CommentKind::Page
    });
    let anchor = match (kind, &input.anchor) {
        (CommentKind::Inline, Some(anchor)) => Some(anchors::check(anchor)?),
        (CommentKind::Inline, None) => return Err(bad("an inline thread needs an anchor")),
        (CommentKind::Page, Some(_)) => return Err(bad("a page comment has no anchor")),
        (CommentKind::Page, None) => None,
    };
    Ok(Place {
        thread: id,
        kind,
        anchor,
        reply: false,
    })
}

async fn body_of(state: &AppState, sent: &Value) -> Result<Body> {
    let people = mentions::people_for(state, &body::addresses(sent)).await?;
    parse(sent, &people)
}

/// `POST /pages/{id}/comments`: a thread root or a reply; mentions, participants and watchers are told once.
pub async fn create(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    input: NewComment,
) -> Result<Comment> {
    acl::page(state, caller, page)
        .await?
        .require(Level::Comment)?;
    let body = body_of(state, &input.body).await?;
    let id = input.id.unwrap_or_else(Uuid::now_v7);
    let place = place(state, page, id, &input).await?;
    let fan = Fanout {
        page,
        comment: id,
        thread: place.thread,
        text: &body.text,
        mentioned: &body.people,
        reply: place.reply,
    };
    let mut plan = fanout::plan(state, caller, &fan).await?;
    let mut tx = db::begin(state).await?;
    acl::page_in(&mut tx, caller, page)
        .await?
        .require(Level::Comment)?;
    insert(&mut tx, caller, (page, id, input.parent_id), &place, &body).await?;
    let added = mentions::sync_comment(&mut tx, caller, (page, id), &body.people).await?;
    plan.retain(|item| item.kind != notify::Kind::Mention || added.contains(&item.person_id));
    let sent = notify::insert_in(&mut tx, caller, &plan).await?;
    audit(
        &mut tx,
        caller,
        "doc_comment.created",
        id,
        (page, place.thread),
    )
    .await?;
    tx.commit().await?;
    events::publish_comment(state, page, id, place.thread, "created");
    notify::announce(state, caller.person_id(), &sent).await;
    comment_reads::one(state, caller, id).await
}

async fn insert(
    tx: &mut Tx,
    caller: &Caller,
    (page, id, parent): (Uuid, Uuid, Option<Uuid>),
    place: &Place,
    body: &Body,
) -> Result<()> {
    let done = sqlx::query(
        "INSERT INTO omz.docs_comments (id, page_id, thread_id, parent_id, kind, body_json, body_text, anchor, \
                                        author_id, api_key_id, via_agent) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(page)
    .bind(place.thread)
    .bind(parent)
    .bind(place.kind.as_str())
    .bind(&body.json)
    .bind(&body.text)
    .bind(&place.anchor)
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .execute(&mut **tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(id_taken());
    }
    Ok(())
}

async fn audit(
    tx: &mut Tx,
    caller: &Caller,
    action: &str,
    comment: Uuid,
    (page, thread): (Uuid, Uuid),
) -> Result<()> {
    let mut data = Map::new();
    data.insert("page_id".to_owned(), json!(page));
    data.insert("thread_id".to_owned(), json!(thread));
    db::audit(tx, caller, action, &format!("comment:{comment}"), data).await?;
    Ok(())
}

/// The comment re-read inside the write, still live: deleted meanwhile is the unknown 404.
async fn hold(tx: &mut Tx, caller: &Caller, id: Uuid, at: &Located, needed: Level) -> Result<()> {
    acl::page_in(tx, caller, at.page_id)
        .await
        .map_err(hidden)?
        .require(needed)?;
    let live: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM omz.docs_comments WHERE id = $1 AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?;
    live.map(|_| ()).ok_or_else(comment_not_found)
}

/// `PATCH /comments/{id}`: the author's new body; people it newly mentions are told.
pub async fn update(state: &AppState, caller: &Caller, id: Uuid, sent: &Value) -> Result<Comment> {
    let at = locate(state, caller, id).await?;
    at.access.require(Level::Comment)?;
    if at.author_id != Some(caller.person_id()) {
        return Err(author_only());
    }
    let body = body_of(state, sent).await?;
    let fan = Fanout {
        page: at.page_id,
        comment: id,
        thread: at.thread_id,
        text: &body.text,
        mentioned: &body.people,
        reply: false,
    };
    let mut plan = fanout::mentions_only(state, caller, &fan).await?;
    let mut tx = db::begin(state).await?;
    hold(&mut tx, caller, id, &at, Level::Comment).await?;
    sqlx::query(
        "UPDATE omz.docs_comments SET body_json = $2, body_text = $3, edited_at = now() WHERE id = $1",
    )
    .bind(id)
    .bind(&body.json)
    .bind(&body.text)
    .execute(&mut *tx)
    .await?;
    let added = mentions::sync_comment(&mut tx, caller, (at.page_id, id), &body.people).await?;
    plan.retain(|item| added.contains(&item.person_id));
    let sent = notify::insert_in(&mut tx, caller, &plan).await?;
    audit(
        &mut tx,
        caller,
        "doc_comment.updated",
        id,
        (at.page_id, at.thread_id),
    )
    .await?;
    tx.commit().await?;
    events::publish_comment(state, at.page_id, id, at.thread_id, "updated");
    notify::announce(state, caller.person_id(), &sent).await;
    comment_reads::one(state, caller, id).await
}

/// `DELETE /comments/{id}`: the author's, or any by a page admin; a tombstone with no body.
pub async fn delete(state: &AppState, caller: &Caller, id: Uuid) -> Result<()> {
    let at = locate(state, caller, id).await?;
    let needed = if at.author_id == Some(caller.person_id()) {
        Level::Comment
    } else {
        Level::Admin
    };
    at.access.require(needed)?;
    let mut tx = db::begin(state).await?;
    hold(&mut tx, caller, id, &at, needed).await?;
    sqlx::query(
        "UPDATE omz.docs_comments SET deleted_at = now(), body_text = '', \
         body_json = '{\"type\":\"doc\",\"content\":[{\"type\":\"paragraph\"}]}' WHERE id = $1",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        caller,
        "doc_comment.deleted",
        id,
        (at.page_id, at.thread_id),
    )
    .await?;
    tx.commit().await?;
    events::publish_comment(state, at.page_id, id, at.thread_id, "deleted");
    Ok(())
}

/// Where a resolve or reopen leaves a thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Thread {
    Resolved,
    Open,
}

/// `POST /comments/{id}/resolve`: thread roots only; a repeat changes nothing.
pub async fn resolve(state: &AppState, caller: &Caller, id: Uuid) -> Result<Comment> {
    settle(state, caller, id, Thread::Resolved).await
}

/// `POST /comments/{id}/reopen`.
pub async fn reopen(state: &AppState, caller: &Caller, id: Uuid) -> Result<Comment> {
    settle(state, caller, id, Thread::Open).await
}

async fn settle(state: &AppState, caller: &Caller, id: Uuid, to: Thread) -> Result<Comment> {
    let on = to == Thread::Resolved;
    let at = locate(state, caller, id).await?;
    at.access.require(Level::Comment)?;
    if at.parent_id.is_some() {
        return Err(bad(
            "resolve or reopen the thread's root comment, not a reply",
        ));
    }
    let mut tx = db::begin(state).await?;
    hold(&mut tx, caller, id, &at, Level::Comment).await?;
    let done = sqlx::query(
        "UPDATE omz.docs_comments SET resolved_at = CASE WHEN $2 THEN now() END, \
                                      resolved_by = CASE WHEN $2 THEN $3::uuid END \
         WHERE id = $1 AND (resolved_at IS NOT NULL) <> $2",
    )
    .bind(id)
    .bind(on)
    .bind(caller.person_id())
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() > 0 {
        let action = if on {
            "doc_comment.resolved"
        } else {
            "doc_comment.reopened"
        };
        audit(&mut tx, caller, action, id, (at.page_id, at.thread_id)).await?;
    }
    tx.commit().await?;
    if done.rows_affected() > 0 {
        let op = if on { "resolved" } else { "reopened" };
        events::publish_comment(state, at.page_id, id, at.thread_id, op);
    }
    comment_reads::one(state, caller, id).await
}

#[cfg(test)]
mod tests {
    use crate::caller::Level;
    use crate::db;
    use crate::m3::comments;
    use crate::m3::pg_tests::{ADA, BOB, Fixture, code, page_comment};

    use super::{hold, locate};

    #[tokio::test]
    async fn the_hold_rereads_the_comment_and_the_access_inside_the_write() {
        let Some(fx) = Fixture::create().await else {
            return;
        };
        let (ada, bob) = (fx.caller(ADA).await, fx.caller(BOB).await);
        let made = comments::create(&fx.state, &ada, fx.page, page_comment("held".to_owned()))
            .await
            .unwrap();
        let at = locate(&fx.state, &bob, made.id).await.unwrap();
        let mut tx = db::begin(&fx.state).await.unwrap();
        hold(&mut tx, &bob, made.id, &at, Level::Comment)
            .await
            .unwrap();
        assert_eq!(
            code(hold(&mut tx, &bob, made.id, &at, Level::Admin).await),
            "docs_level_required"
        );
        tx.rollback().await.unwrap();
        comments::delete(&fx.state, &ada, made.id).await.unwrap();
        let mut tx = db::begin(&fx.state).await.unwrap();
        assert_eq!(
            code(hold(&mut tx, &bob, made.id, &at, Level::Comment).await),
            "not_found"
        );
        tx.rollback().await.unwrap();
        fx.close().await;
    }
}
