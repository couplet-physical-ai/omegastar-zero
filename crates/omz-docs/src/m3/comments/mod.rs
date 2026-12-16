//! Comments: page and inline threads, replies, edit,
//! delete (a tombstone that keeps replies threaded), resolve and reopen.
//! Lists live in `comment_reads`, anchors in `anchors`, mentions in `mentions`.

mod body;
mod fanout;
mod write;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, ListQuery, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use crate::m3::comment_reads::{self, CommentFilter, CommentPage};
use crate::m3::reactions::Reaction;
use crate::principals::Person;

pub use body::{Body, MAX_BODY_BYTES, addresses, markdown, parse};
pub use write::{create, delete, locate, reopen, resolve, update};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = DocsCommentKind)]
pub enum CommentKind {
    Page,
    Inline,
}

impl CommentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Inline => "inline",
        }
    }
}

/// A new comment, thread root or reply.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsNewComment)]
pub struct NewComment {
    /// Client-chosen id; one already used is 409 `docs_id_taken`.
    pub id: Option<Uuid>,
    /// page | inline on a new thread (inline when it has an anchor, page otherwise); a reply takes its thread's kind.
    pub kind: Option<CommentKind>,
    /// Markdown text with `@[Name](person:<uuid>)` mentions, or a `ProseMirror` doc in the comment subset.
    #[schema(value_type = Object)]
    pub body: Value,
    /// Reply to this comment of the same page.
    pub parent_id: Option<Uuid>,
    /// Required on inline thread roots: `{start, end, quote, blockId?, offset?}`; replies store none.
    #[schema(value_type = Option<Object>)]
    pub anchor: Option<Value>,
}

/// A new body for your own comment.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsCommentPatch)]
pub struct CommentPatch {
    #[schema(value_type = Object)]
    pub body: Value,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsCommentResolved)]
pub struct Resolved {
    pub at: DateTime<Utc>,
    pub by: Option<Person>,
}

/// One comment; thread roots in a list carry their replies.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsThreadComment)]
pub struct Comment {
    pub id: Uuid,
    pub page_id: Uuid,
    pub thread_id: Uuid,
    pub parent_id: Option<Uuid>,
    /// page | inline
    pub kind: String,
    /// The `ProseMirror` doc; empty once deleted.
    #[schema(value_type = Object)]
    pub body: Value,
    pub body_text: String,
    /// The body as Markdown, mentions as `@[Name](person:<uuid>)`.
    pub markdown: String,
    #[schema(value_type = Option<Object>)]
    pub anchor: Option<Value>,
    /// Thread roots only.
    pub resolved: Option<Resolved>,
    pub author: Option<Person>,
    /// Written by an agent through MCP.
    pub via_agent: bool,
    pub created_at: DateTime<Utc>,
    pub edited_at: Option<DateTime<Utc>>,
    pub deleted: bool,
    pub reactions: Vec<Reaction>,
    /// Thread roots in a list: their replies, oldest first, at most 100.
    #[serde(skip_serializing_if = "Option::is_none", default)]
    #[schema(no_recursion)]
    pub replies: Option<Vec<Comment>>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub reply_count: Option<i64>,
}

/// A page 404 met while finding a comment is that comment's 404.
pub fn hidden(error: Error) -> Error {
    if matches!(error, Error::NotFound { .. }) {
        comment_not_found()
    } else {
        error
    }
}

pub fn comment_not_found() -> Error {
    Error::NotFound { what: "comment" }
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct PageList {
    pub limit: Option<u32>,
    /// `next_cursor` of the previous page.
    pub cursor: Option<String>,
    /// page | inline
    pub kind: Option<CommentKind>,
    /// false | true | all (default all)
    pub resolved: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/comments", operation_id = "docs.comments_list", tag = "docs",
    summary = "List a page's comment threads with their replies",
    description = "List the comment threads of a page you can view, newest first, each with its replies (oldest \
first, at most 100) and reaction counts. kind filters page or inline threads; resolved is false, true or all \
(default all). A deleted root stays listed, empty, while a reply lives. Bodies come as ProseMirror JSON, plain \
text and Markdown with @[Name](person:<uuid>) mentions. Paged by limit and cursor. Writes nothing.",
    params(("id" = Uuid, Path)),
    responses((status = 200, body = CommentPage), (status = 404, description = "No such page you can view")))]
pub async fn comments_list(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(list): Query<PageList>,
) -> Result<Json<CommentPage>> {
    caller.read()?;
    let filter = CommentFilter::parse(list.kind, list.resolved.as_deref())?;
    let query = ListQuery {
        limit: list.limit,
        cursor: list.cursor,
    };
    comment_reads::list(&state, &caller, id, &query, filter)
        .await
        .map(Json)
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/comments", operation_id = "docs.comment_create", tag = "docs",
    summary = "Comment on a page, start an inline thread or reply",
    description = "Add a comment to a page you may comment on. body is Markdown (mention people as \
@[Name](person:<uuid>), ids from principals_list or People) or a ProseMirror doc limited to paragraphs, lists, \
quotes, code and simple marks. A new thread is kind page, or inline with anchor {start, end, quote, blockId?, \
offset?}; kind defaults from whether an anchor is sent. parent_id replies in that comment's thread. Mentioned people who can view the page, the \
thread's earlier participants and the page's watchers are notified once; never you.",
    params(("id" = Uuid, Path)), request_body = NewComment,
    responses((status = 201, body = Comment), (status = 403, description = "Needs comment access"),
              (status = 409, description = "docs_id_taken"), (status = 422, description = "Bad body or anchor")))]
pub async fn comment_create(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(input): Json<NewComment>,
) -> Result<(StatusCode, Json<Comment>)> {
    caller.write()?;
    let comment = create(&state, &caller, id, input).await?;
    Ok((StatusCode::CREATED, Json(comment)))
}

#[utoipa::path(patch, path = "/api/v1/docs/comments/{id}", operation_id = "docs.comment_update", tag = "docs",
    summary = "Edit your own comment",
    description = "Replace the body of a comment you wrote (Markdown with @[Name](person:<uuid>) mentions, or a \
ProseMirror doc in the comment subset). Only people the new body mentions for the first time are notified; a \
mention that stays is never sent again. Someone else's comment is 403 docs_comment_author_only; a deleted one is 404.",
    params(("id" = Uuid, Path)), request_body = CommentPatch,
    responses((status = 200, body = Comment), (status = 403, description = "Not yours"),
              (status = 404, description = "No such comment you can view")))]
pub async fn comment_update(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(patch): Json<CommentPatch>,
) -> Result<Json<Comment>> {
    caller.write()?;
    update(&state, &caller, id, &patch.body).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/comments/{id}", operation_id = "docs.comment_delete", tag = "docs",
    summary = "Delete a comment, keeping its replies threaded",
    description = "Delete a comment you wrote, or any comment on a page you administer. It becomes a tombstone: its \
body goes, and a thread root with live replies stays listed, empty, so the replies keep their thread. Deleting \
again is 404. Reactions on it stay stored but are no longer shown.",
    params(("id" = Uuid, Path)),
    responses((status = 204), (status = 403, description = "Not yours and not a page admin"),
              (status = 404, description = "No such comment you can view")))]
pub async fn comment_delete(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    caller.write()?;
    delete(&state, &caller, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(post, path = "/api/v1/docs/comments/{id}/resolve", operation_id = "docs.comment_resolve",
    tag = "docs", summary = "Resolve a comment thread",
    description = "Mark a thread resolved (send the root comment's id; a reply's id is 400). Needs comment access to \
the page. Resolving a resolved thread changes nothing and keeps who resolved it first. Lists filter by \
resolved=false|true|all; comment_reopen undoes it.",
    params(("id" = Uuid, Path)),
    responses((status = 200, body = Comment), (status = 400, description = "Not a thread root"),
              (status = 404, description = "No such comment you can view")))]
pub async fn comment_resolve(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Comment>> {
    caller.write()?;
    resolve(&state, &caller, id).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/docs/comments/{id}/reopen", operation_id = "docs.comment_reopen",
    tag = "docs", summary = "Reopen a resolved comment thread",
    description = "Reopen a resolved thread (send the root comment's id; a reply's id is 400). Needs comment access \
to the page. Reopening an open thread changes nothing. The thread shows again under resolved=false.",
    params(("id" = Uuid, Path)),
    responses((status = 200, body = Comment), (status = 400, description = "Not a thread root"),
              (status = 404, description = "No such comment you can view")))]
pub async fn comment_reopen(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Comment>> {
    caller.write()?;
    reopen(&state, &caller, id).await.map(Json)
}
