//! Access requests: a person who cannot use a page as they need asks for a level; the page's admins hear about it
//! and grant (the requester's person key goes into the page's governing access list) or deny it.
//! Asking never says whether the page exists.

mod ask;
mod decide;
mod withdraw;

use axum::Json;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use chrono::{DateTime, Utc};
use omz_core::page::Page;
use omz_core::{AppState, Error, ListQuery, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::FromRow;
use utoipa::{IntoParams, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};

pub use ask::ask;
pub use decide::{deny, grant};
pub use withdraw::withdraw;

macro_rules! request_columns {
    () => {
        "SELECT r.id, r.page_id, coalesce(p.title, '') AS page_title, s.key AS space_key, \
                coalesce(omz.docs_person_json(r.person_id), '{}'::jsonb) AS person, \
                CASE r.level WHEN 1 THEN 'view' WHEN 2 THEN 'comment' ELSE 'edit' END AS level, r.message, r.status, \
                omz.docs_person_json(r.decided_by) AS decided_by, r.created_at \
         FROM omz.docs_access_requests r"
    };
}

/// Longest request message, in characters.
pub const MAX_MESSAGE_CHARS: usize = 1000;
/// The stale hint when the requester left.
pub const STALE_INACTIVE: &str = "the requester is no longer active";
/// The stale hint when the page went to another space.
pub const STALE_MOVED: &str =
    "the page moved to another space since the request; ask them to request again";

/// What you ask for on a page.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsAccessRequestIn)]
pub struct AskIn {
    /// view | comment | edit
    pub level: Level,
    /// Why you need it, at most 1000 characters.
    #[serde(default)]
    pub message: String,
}

/// How an admin grants a request.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsAccessGrantIn)]
pub struct GrantIn {
    /// The level to give (view, comment or edit); the requested one when absent.
    pub level: Option<Level>,
}

/// Your request went in, or nothing happened; the answer is the same either way.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsAccessAsked)]
pub struct Asked {
    pub requested: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema, FromRow)]
#[schema(as = DocsAccessRequest)]
pub struct AccessRequest {
    pub id: Uuid,
    pub page_id: Option<Uuid>,
    pub page_title: String,
    pub space_key: String,
    /// The requester.
    #[schema(value_type = Object)]
    pub person: Value,
    /// view | comment | edit
    pub level: String,
    pub message: String,
    /// pending | granted | denied
    pub status: String,
    #[schema(value_type = Option<Object>)]
    pub decided_by: Option<Value>,
    pub created_at: DateTime<Utc>,
}

/// One page of requests.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsAccessRequestPage)]
pub struct AccessRequestPage {
    pub items: Vec<AccessRequest>,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct RequestList {
    pub limit: Option<u32>,
    pub cursor: Option<String>,
    /// pending (default) | all
    pub status: Option<String>,
    /// Only this page's requests.
    pub page_id: Option<Uuid>,
}

pub(crate) fn not_found() -> Error {
    Error::NotFound {
        what: "access request",
    }
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/access-requests", operation_id = "docs.access_request_create",
    tag = "docs", summary = "Ask for access to a page",
    description = "Ask a page's admins for view, comment or edit access, with an optional message (at most 1000 \
characters). The page's admins are notified. Asking again while a request is pending updates it; asking for a \
level you already hold does nothing. The answer is {requested: true} whether or not the page exists or you can \
see it, so asking reveals nothing.",
    params(("id" = Uuid, Path)), request_body = AskIn,
    responses((status = 202, body = Asked), (status = 400, description = "Bad level or message")))]
pub async fn access_request_create(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(input): Json<AskIn>,
) -> Result<(StatusCode, Json<Asked>)> {
    caller.read()?;
    ask(&state, &caller, id, &input).await?;
    Ok((StatusCode::ACCEPTED, Json(Asked { requested: true })))
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}/access-requests", operation_id = "docs.access_request_withdraw",
    tag = "docs", summary = "Withdraw your pending access request on a page",
    description = "Take back the access request you have pending on a page, before its admins decide it. Only your \
own request, and only while it is pending: a granted or denied one stays as it was. The answer is 204 whether or not \
you had one, so withdrawing reveals nothing about the page.",
    params(("id" = Uuid, Path)),
    responses((status = 204, description = "Nothing of yours is pending on the page now")))]
pub async fn access_request_withdraw(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    caller.read()?;
    withdraw(&state, &caller, id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[utoipa::path(get, path = "/api/v1/docs/access-requests", operation_id = "docs.access_requests_list", tag = "docs",
    summary = "List access requests you can decide",
    description = "List access requests on pages you administer, newest first: pending ones by default, \
status=all for decided ones too, page_id for one page. Each names the page, its space, the requester, the level, \
the message and the status. Paged by limit and cursor. Writes nothing.",
    responses((status = 200, body = AccessRequestPage)))]
pub async fn access_requests_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(list): Query<RequestList>,
) -> Result<Json<AccessRequestPage>> {
    caller.read()?;
    let all = match list.status.as_deref().map(str::trim) {
        None | Some("" | "pending") => false,
        Some("all") => true,
        Some(_) => {
            return Err(Error::BadRequest {
                code: "bad_request",
                message: "status is pending or all".to_owned(),
            });
        }
    };
    let query = ListQuery {
        limit: list.limit,
        cursor: list.cursor,
    };
    let before: Option<Uuid> = query.cursor_key()?;
    let rows: Vec<AccessRequest> = sqlx::query_as(
        concat!(
        request_columns!(),
        " JOIN omz.docs_pages p ON p.id = r.page_id JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE ($1 OR r.status = 'pending') AND ($2::uuid IS NULL OR r.page_id = $2) \
           AND ($3::uuid IS NULL OR r.id < $3) AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
           AND (s.shared OR s.owner_id = $5) \
           AND ($6 OR greatest(coalesce((SELECT l.level FROM omz.docs_acl_levels($4) l WHERE l.acl_id = p.acl_id), 0), \
                               coalesce((SELECT l.level FROM omz.docs_acl_levels($4) l WHERE l.acl_id = s.acl_id), 0)) \
                      = 4) \
         ORDER BY r.id DESC LIMIT $7"
    ))
    .bind(all)
    .bind(list.page_id)
    .bind(before)
    .bind(caller.keys())
    .bind(caller.person_id())
    .bind(caller.super_admin())
    .bind(query.fetch())
    .fetch_all(state.db()?.pool())
    .await?;
    let page = Page::from_rows(rows, &query, |row| row.id)?;
    Ok(Json(AccessRequestPage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

#[utoipa::path(post, path = "/api/v1/docs/access-requests/{id}/grant", operation_id = "docs.access_request_grant",
    tag = "docs", summary = "Grant an access request",
    description = "Grant a pending request on a page you administer: the requester's person key goes into the \
page's access list (the space's list when the page inherits it) at the requested level, or at level when you send \
one (view, comment or edit). The requester is notified. A decided request is 409 docs_request_decided; a requester \
who left or a page that moved space is 409 docs_request_stale.",
    params(("id" = Uuid, Path)), request_body = GrantIn,
    responses((status = 200, body = AccessRequest), (status = 403, description = "Not a page admin"),
              (status = 404, description = "No such request you can see"), (status = 409, description = "Decided or stale")))]
pub async fn access_request_grant(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    input: Option<Json<GrantIn>>,
) -> Result<Json<AccessRequest>> {
    caller.write()?;
    let level = input.and_then(|Json(input)| input.level);
    grant(&state, &caller, id, level).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/docs/access-requests/{id}/deny", operation_id = "docs.access_request_deny",
    tag = "docs", summary = "Deny an access request",
    description = "Deny a pending request on a page you administer; nothing is granted and nobody is notified. A \
decided request is 409 docs_request_decided.",
    params(("id" = Uuid, Path)),
    responses((status = 200, body = AccessRequest), (status = 403, description = "Not a page admin"),
              (status = 404, description = "No such request you can see"), (status = 409, description = "Decided")))]
pub async fn access_request_deny(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<AccessRequest>> {
    caller.write()?;
    deny(&state, &caller, id).await.map(Json)
}

/// One request as the list shows it.
pub async fn read(state: &AppState, id: Uuid) -> Result<AccessRequest> {
    let found: Option<AccessRequest> = sqlx::query_as(
        concat!(
        request_columns!(),
        " LEFT JOIN omz.docs_pages p ON p.id = r.page_id JOIN omz.docs_spaces s ON s.id = r.space_id WHERE r.id = $1"
    ))
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?;
    found.ok_or_else(not_found)
}
