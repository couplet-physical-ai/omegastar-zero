//! Comment reads: a page's threads newest first, each with its replies oldest first, and single comments.
//! The access decision and the rows come from one snapshot.

use chrono::{DateTime, Utc};
use omz_core::page::Page;
use omz_core::{AppState, Error, ListQuery, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::{FromRow, PgConnection};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::{self, acl};
use crate::m3::comments::{Comment, CommentKind, Resolved, comment_not_found, hidden, markdown};
use crate::m3::reactions::{self, Reaction};
use crate::principals::Person;

/// Replies a listed thread shows, oldest first.
pub const MAX_REPLIES: i64 = 100;

/// One page of threads.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsCommentPage)]
pub struct CommentPage {
    pub items: Vec<Comment>,
    pub next_cursor: Option<String>,
}

/// Which threads a list shows.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CommentFilter {
    pub kind: Option<CommentKind>,
    /// None: resolved and open alike.
    pub resolved: Option<bool>,
}

impl CommentFilter {
    pub fn parse(kind: Option<CommentKind>, resolved: Option<&str>) -> Result<Self> {
        let resolved = match resolved.map(str::trim) {
            None | Some("" | "all") => None,
            Some("true") => Some(true),
            Some("false") => Some(false),
            Some(_) => {
                return Err(Error::BadRequest {
                    code: "bad_request",
                    message: "resolved is false, true or all".to_owned(),
                });
            }
        };
        Ok(Self { kind, resolved })
    }
}

#[derive(FromRow)]
struct Row {
    id: Uuid,
    page_id: Uuid,
    thread_id: Uuid,
    parent_id: Option<Uuid>,
    kind: String,
    body_json: Value,
    body_text: String,
    anchor: Option<Value>,
    resolved_at: Option<DateTime<Utc>>,
    resolver: Option<Value>,
    author: Option<Value>,
    via_agent: bool,
    created_at: DateTime<Utc>,
    edited_at: Option<DateTime<Utc>>,
    deleted: bool,
}

macro_rules! columns {
    () => {
        "c.id, c.page_id, c.thread_id, c.parent_id, c.kind, c.body_json, c.body_text, c.anchor, c.resolved_at, \
         omz.docs_person_json(c.resolved_by) AS resolver, omz.docs_person_json(c.author_id) AS author, \
         c.via_agent, c.created_at, c.edited_at, c.deleted_at IS NOT NULL AS deleted"
    };
}

fn person(value: Option<Value>) -> Option<Person> {
    value.and_then(|value| serde_json::from_value(value).ok())
}

fn comment(row: Row, reactions: Vec<Reaction>) -> Comment {
    let root = row.parent_id.is_none();
    let resolved = row.resolved_at.filter(|_| root).map(|at| Resolved {
        at,
        by: person(row.resolver),
    });
    let markdown = if row.deleted {
        String::new()
    } else {
        markdown(&row.body_json)
    };
    Comment {
        id: row.id,
        page_id: row.page_id,
        thread_id: row.thread_id,
        parent_id: row.parent_id,
        kind: row.kind,
        body: row.body_json,
        body_text: row.body_text,
        markdown,
        anchor: row.anchor,
        resolved,
        author: person(row.author),
        via_agent: row.via_agent,
        created_at: row.created_at,
        edited_at: row.edited_at,
        deleted: row.deleted,
        reactions: if row.deleted { Vec::new() } else { reactions },
        replies: None,
        reply_count: None,
    }
}

/// `GET /pages/{id}/comments`.
pub async fn list(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    query: &ListQuery,
    filter: CommentFilter,
) -> Result<CommentPage> {
    let before: Option<Uuid> = query.cursor_key()?;
    let mut tx = db::snapshot(state).await?;
    acl::page_on(&mut tx, caller, page).await?;
    let roots: Vec<Row> = sqlx::query_as(concat!(
        "SELECT ",
        columns!(),
        " FROM omz.docs_comments c \
         WHERE c.page_id = $1 AND c.parent_id IS NULL \
           AND ($2::text IS NULL OR c.kind = $2) \
           AND ($3::bool IS NULL OR (c.resolved_at IS NOT NULL) = $3) \
           AND ($4::uuid IS NULL OR c.id < $4) \
           AND (c.deleted_at IS NULL OR EXISTS (SELECT 1 FROM omz.docs_comments r \
                WHERE r.thread_id = c.id AND r.id <> c.id AND r.deleted_at IS NULL)) \
         ORDER BY c.id DESC LIMIT $5"
    ))
    .bind(page)
    .bind(filter.kind.map(CommentKind::as_str))
    .bind(filter.resolved)
    .bind(before)
    .bind(query.fetch())
    .fetch_all(&mut *tx)
    .await?;
    let threads: Vec<Uuid> = roots.iter().map(|row| row.id).collect();
    let replies: Vec<Row> = sqlx::query_as(concat!(
        "SELECT ",
        columns!(),
        " FROM (SELECT r.*, row_number() OVER (PARTITION BY r.thread_id ORDER BY r.id) AS n \
                                FROM omz.docs_comments r \
                                WHERE r.thread_id = ANY($1) AND r.parent_id IS NOT NULL \
                                  AND r.deleted_at IS NULL) c \
         WHERE c.n <= $2 ORDER BY c.thread_id, c.id"
    ))
    .bind(&threads)
    .bind(MAX_REPLIES)
    .fetch_all(&mut *tx)
    .await?;
    let counts: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT thread_id, count(*) FROM omz.docs_comments \
         WHERE thread_id = ANY($1) AND parent_id IS NOT NULL AND deleted_at IS NULL GROUP BY thread_id",
    )
    .bind(&threads)
    .fetch_all(&mut *tx)
    .await?;
    let mut ids = threads.clone();
    ids.extend(replies.iter().map(|row| row.id));
    let mut shown = reactions::for_comments(&mut tx, caller, &ids).await?;
    tx.commit().await?;
    let mut items = Vec::with_capacity(roots.len());
    let mut replies = replies.into_iter().peekable();
    for row in roots {
        let thread = row.id;
        let mut under = Vec::new();
        while let Some(reply) = replies.next_if(|reply| reply.thread_id == thread) {
            let reacted = shown.remove(&reply.id).unwrap_or_default();
            under.push(comment(reply, reacted));
        }
        let reacted = shown.remove(&thread).unwrap_or_default();
        let mut root = comment(row, reacted);
        root.reply_count = Some(
            counts
                .iter()
                .find(|(id, _)| *id == thread)
                .map_or(0, |(_, count)| *count),
        );
        root.replies = Some(under);
        items.push(root);
    }
    let page = Page::from_rows(items, query, |item| item.id)?;
    Ok(CommentPage {
        items: page.items,
        next_cursor: page.next_cursor,
    })
}

/// One live comment the caller can view, without replies.
pub async fn one(state: &AppState, caller: &Caller, id: Uuid) -> Result<Comment> {
    let mut tx = db::snapshot(state).await?;
    let found = row(&mut tx, id).await?.ok_or_else(comment_not_found)?;
    acl::page_on(&mut tx, caller, found.page_id)
        .await
        .map_err(hidden)?;
    let mut shown = reactions::for_comments(&mut tx, caller, &[id]).await?;
    tx.commit().await?;
    Ok(comment(found, shown.remove(&id).unwrap_or_default()))
}

async fn row(conn: &mut PgConnection, id: Uuid) -> Result<Option<Row>> {
    Ok(sqlx::query_as(concat!(
        "SELECT ",
        columns!(),
        " FROM omz.docs_comments c WHERE c.id = $1 AND c.deleted_at IS NULL"
    ))
    .bind(id)
    .fetch_optional(conn)
    .await?)
}

#[cfg(test)]
mod tests {
    use super::CommentFilter;
    use crate::m3::comments::CommentKind;

    #[test]
    fn the_resolved_filter_takes_false_true_or_all() {
        let open = CommentFilter::parse(Some(CommentKind::Inline), Some("false")).unwrap();
        assert_eq!(open.resolved, Some(false));
        assert_eq!(open.kind, Some(CommentKind::Inline));
        assert_eq!(
            CommentFilter::parse(None, Some(" true ")).unwrap().resolved,
            Some(true)
        );
        for all in [None, Some(""), Some("all")] {
            assert_eq!(CommentFilter::parse(None, all).unwrap().resolved, None);
        }
        assert!(CommentFilter::parse(None, Some("yes")).is_err());
    }
}
