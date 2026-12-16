//! Backlinks: the pages that link to (or include) a page, only those the caller can view.

use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Result};
use sqlx::AssertSqlSafe;
use utoipa::OpenApi;
use uuid::Uuid;

use super::labels::{PAGE_REF, PageRef, PageRefs, Paged, VISIBLE, VISIBLE_JOINS};
use crate::caller::{Caller, Level};
use crate::db::acl;

#[derive(OpenApi)]
#[openapi(paths(backlinks_get))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/backlinks", get(backlinks_get))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/backlinks", operation_id = "docs.page_backlinks", tag = "docs",
    summary = "List the pages you can view that link to or include a page",
    description = "Pages whose current content links to the page (a page link or an include), newest linking page \
first, each once; a page's links to itself are left out, and so are linking pages you cannot view, trashed pages and \
pages of deleted spaces. Items are page summaries (id, title, icon, space_key, parent_id, status, edited_at). Paged: \
limit 1 to 200 (default 50), next_cursor for the next page. Writes nothing (a server admin's read of a page no grant \
of theirs reaches is audited). Errors: 400 for a bad cursor, 403 without docs:read, 404 for a page you cannot view.",
    params(("id" = Uuid, Path, description = "Page id"), Paged),
    responses((status = 200, body = PageRefs)))]
async fn backlinks_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(paged): Query<Paged>,
) -> Result<Json<PageRefs>> {
    caller.read()?;
    backlinks(&state, &caller, id, &paged.into())
        .await
        .map(Json)
}

/// The visible pages linking to `id`, newest first, keyset on their id.
pub async fn backlinks(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    list: &ListQuery,
) -> Result<PageRefs> {
    let access = acl::page(state, caller, id).await?;
    access.require(Level::View)?;
    acl::audit_break_glass(state, caller, &access).await?;
    let before = list.cursor_key::<Uuid>()?.unwrap_or(Uuid::max());
    let rows = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {PAGE_REF} FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id {VISIBLE_JOINS} \
         WHERE p.id IN (SELECT l.from_page FROM omz.docs_page_links l \
                        WHERE l.to_page = $3 AND l.kind IN ('page', 'include') AND l.from_page <> $3) \
           AND p.id < $4 AND {VISIBLE} \
         ORDER BY p.id DESC LIMIT $5"
    )))
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(id)
    .bind(before)
    .bind(list.fetch())
    .bind(caller.person_id())
    .fetch_all(state.db()?.pool())
    .await?;
    let page = Page::from_rows(rows, list, |row: &PageRef| row.id)?;
    Ok(PageRefs {
        items: page.items,
        next_cursor: page.next_cursor,
    })
}
