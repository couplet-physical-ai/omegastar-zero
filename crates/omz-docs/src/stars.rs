//! Stars: pages and spaces a person marks to find again (`docs.favorite_*` keep their v0.1 ids), listed newest
//! first and only while the caller can still view them.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::routing::{get, put};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use serde::Serialize;
use serde_json::Map;
use sqlx::FromRow;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::{self, Tx, acl};
use crate::error::page_not_found;
use crate::page_reads::{self, PageSummary, Paged};
use crate::spaces::{self, Space};

/// Whether the target is starred now.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsStarred)]
pub struct Starred {
    pub starred: bool,
}

/// One starred page or space.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsStarredItem)]
pub struct StarredItem {
    /// page | space
    pub kind: String,
    pub page: Option<PageSummary>,
    pub space: Option<Space>,
    pub starred_at: DateTime<Utc>,
}

/// One page of stars.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsStarredPage)]
pub struct StarredPage {
    pub items: Vec<StarredItem>,
    pub next_cursor: Option<String>,
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/star", operation_id = "docs.favorite_add", tag = "docs",
    summary = "Star a page",
    description = "Star page id for yourself so it shows in docs.favorites_list (idempotent; answers {starred: \
true}). Needs view on the page; a page in the trash cannot be starred (404 not_found, as for a hidden or unknown \
page). Stars are private: nobody else sees them.",
    params(("id" = Uuid, Path)), responses((status = 200, body = Starred)))]
async fn favorite_add(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Starred>> {
    caller.read()?;
    set_page(&state, &caller, id, true).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}/star", operation_id = "docs.favorite_remove", tag = "docs",
    summary = "Unstar a page",
    description = "Remove your star from page id (idempotent; answers {starred: false}). Works on a page in the \
trash too; 404 not_found when the page is unknown or hidden from you.",
    params(("id" = Uuid, Path)), responses((status = 200, body = Starred)))]
async fn favorite_remove(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Starred>> {
    caller.read()?;
    set_page(&state, &caller, id, false).await.map(Json)
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
async fn set_page(state: &AppState, c: &Caller, id: Uuid, on: bool) -> Result<Starred> {
    let mut tx = db::begin(state).await?;
    let a = acl::page_any_in(&mut tx, c, id).await?;
    if on && a.trashed {
        return Err(page_not_found());
    }
    let action = if on {
        "docs.page_starred"
    } else {
        "docs.page_unstarred"
    };
    mark(tx, c, ("page", id), action, on).await
}

#[utoipa::path(put, path = "/api/v1/docs/spaces/{key}/star", operation_id = "docs.space_star", tag = "docs",
    summary = "Star a space",
    description = "Star space key for yourself so it shows in docs.favorites_list and in docs.spaces_list with \
starred=true (idempotent; answers {starred: true}). Any space you can see, including one you see only through a \
shared page. 404 not_found when it is unknown or hidden from you.",
    params(("key" = String, Path)), responses((status = 200, body = Starred)))]
async fn space_star(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
) -> Result<Json<Starred>> {
    caller.read()?;
    set_space(&state, &caller, &key, true).await.map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/spaces/{key}/star", operation_id = "docs.space_unstar", tag = "docs",
    summary = "Unstar a space",
    description = "Remove your star from space key (idempotent; answers {starred: false}). 404 not_found when the \
space is unknown or hidden from you.",
    params(("key" = String, Path)), responses((status = 200, body = Starred)))]
async fn space_unstar(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
) -> Result<Json<Starred>> {
    caller.read()?;
    set_space(&state, &caller, &key, false).await.map(Json)
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
async fn set_space(state: &AppState, c: &Caller, key: &str, on: bool) -> Result<Starred> {
    let mut tx = db::begin(state).await?;
    let a = acl::space_in(&mut tx, c, key).await?;
    let action = if on {
        "docs.space_starred"
    } else {
        "docs.space_unstarred"
    };
    mark(tx, c, ("space", a.space_id), action, on).await
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
async fn mark(
    mut tx: Tx,
    c: &Caller,
    (kind, id): (&str, Uuid),
    action: &str,
    on: bool,
) -> Result<Starred> {
    sqlx::query(
        "WITH gone AS (DELETE FROM omz.docs_stars \
                       WHERE NOT $4 AND person_id = $1 AND target_kind = $2 AND target_id = $3) \
         INSERT INTO omz.docs_stars (person_id, target_kind, target_id) SELECT $1, $2, $3 WHERE $4 \
         ON CONFLICT DO NOTHING",
    )
    .bind(c.person_id())
    .bind(kind)
    .bind(id)
    .bind(on)
    .execute(&mut *tx)
    .await?;
    db::audit(&mut tx, c, action, &format!("{kind}:{id}"), Map::new()).await?;
    tx.commit().await?;
    Ok(Starred { starred: on })
}

const VISIBLE: &str = "CASE WHEN x.target_kind = 'page' THEN EXISTS ( \
       SELECT 1 FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
       LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
       LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id \
       WHERE p.id = x.target_id AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
         AND (s.shared OR s.owner_id = $1) AND ($3 OR m.level IS NOT NULL OR sl.level = 4)) \
     ELSE EXISTS ( \
       SELECT 1 FROM omz.docs_spaces s LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id \
       WHERE s.id = x.target_id AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $1) \
         AND ($3 OR sl.level IS NOT NULL OR EXISTS ( \
           SELECT 1 FROM omz.docs_pages p JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
           WHERE p.space_id = s.id AND p.deleted_at IS NULL))) END";

#[derive(FromRow)]
struct StarRow {
    kind: String,
    id: Uuid,
    at: DateTime<Utc>,
}

#[utoipa::path(get, path = "/api/v1/docs/starred", operation_id = "docs.favorites_list", tag = "docs",
    summary = "List your starred pages and spaces",
    description = "List the pages and spaces you starred, newest star first: each item has kind (page or space), \
page (a page summary) or space, and starred_at. Only what you can still view is listed; a star on a page you lost \
access to stays stored but hidden. Paged with limit (1-200) and cursor. Was GET /me/favorites in v0.1.",
    params(Paged), responses((status = 200, body = StarredPage)))]
async fn favorites_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(q): Query<Paged>,
) -> Result<Json<StarredPage>> {
    caller.read()?;
    let page = starred(&state, &caller, &q.list()).await?;
    Ok(Json(StarredPage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

/// The caller's stars, newest first, keyset on (`starred_at`, id).
pub async fn starred(state: &AppState, c: &Caller, q: &ListQuery) -> Result<Page<StarredItem>> {
    let (at, after) = q.cursor_key::<(DateTime<Utc>, Uuid)>()?.unzip();
    let sql = format!(
        "SELECT x.target_kind AS kind, x.target_id AS id, x.created_at AS at FROM omz.docs_stars x \
         WHERE x.person_id = $1 AND ($4::timestamptz IS NULL OR (x.created_at, x.target_id) < ($4, $5::uuid)) \
           AND {VISIBLE} ORDER BY x.created_at DESC, x.target_id DESC LIMIT $6"
    );
    let rows: Vec<StarRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(c.person_id())
        .bind(c.keys())
        .bind(c.super_admin())
        .bind(at)
        .bind(after)
        .bind(q.fetch())
        .fetch_all(state.db()?.pool())
        .await?;
    let rows = Page::from_rows(rows, q, |r| (r.at, r.id))?;
    Ok(Page {
        items: hydrate(state, c, rows.items).await?,
        next_cursor: rows.next_cursor,
    })
}

async fn hydrate(state: &AppState, c: &Caller, rows: Vec<StarRow>) -> Result<Vec<StarredItem>> {
    let ids: Vec<Uuid> = rows
        .iter()
        .filter(|r| r.kind == "page")
        .map(|r| r.id)
        .collect();
    let mut pages: HashMap<Uuid, PageSummary> = page_reads::summaries(state, c, &ids, false)
        .await?
        .into_iter()
        .map(|p| (p.id, p))
        .collect();
    let mut out = Vec::with_capacity(rows.len());
    for r in rows {
        let (page, space) = if r.kind == "page" {
            (pages.remove(&r.id), None)
        } else {
            (None, space_of(state, c, r.id).await?)
        };
        if page.is_some() || space.is_some() {
            out.push(StarredItem {
                kind: r.kind,
                page,
                space,
                starred_at: r.at,
            });
        }
    }
    Ok(out)
}

async fn space_of(state: &AppState, c: &Caller, id: Uuid) -> Result<Option<Space>> {
    match spaces::fetch(state, c, id).await {
        Ok(s) => Ok(Some(s)),
        Err(Error::NotFound { .. }) => Ok(None),
        Err(e) => Err(e),
    }
}

/// How many of the caller's stars point at pages and spaces it can view now.
pub async fn visible_count(state: &AppState, c: &Caller) -> Result<i64> {
    let sql = format!("SELECT count(*) FROM omz.docs_stars x WHERE x.person_id = $1 AND {VISIBLE}");
    Ok(sqlx::query_scalar(sqlx::AssertSqlSafe(sql))
        .bind(c.person_id())
        .bind(c.keys())
        .bind(c.super_admin())
        .fetch_one(state.db()?.pool())
        .await?)
}

#[derive(OpenApi)]
#[openapi(
    paths(
        favorite_add,
        favorite_remove,
        space_star,
        space_unstar,
        favorites_list
    ),
    components(schemas(Starred, StarredItem, StarredPage))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/pages/{id}/star",
            put(favorite_add).delete(favorite_remove),
        )
        .route(
            "/api/v1/docs/spaces/{key}/star",
            put(space_star).delete(space_unstar),
        )
        .route("/api/v1/docs/starred", get(favorites_list))
        .with_state(state)
}
