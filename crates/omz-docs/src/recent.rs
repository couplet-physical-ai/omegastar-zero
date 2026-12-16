//! Recent pages: the pages a person visited or edited lately (`omz.docs_visits`), newest first, only pages they can
//! view now, so a page they lost access to never shows up.

use std::collections::HashMap;

use axum::extract::{Query, State};
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Result};
use serde::{Deserialize, Serialize};
use sqlx::PgExecutor;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::acl;
use crate::page_reads::{self, PageSummary, Paged};

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct RecentFilter {
    /// Only pages of this space (its key).
    pub space: Option<String>,
    /// true = only pages you edited, by edit time.
    pub edited: Option<bool>,
}

/// A recent page: its summary plus when you last visited (or, with `edited=true`, edited) it.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsVisit)]
pub struct Visit {
    #[serde(flatten)]
    pub page: PageSummary,
    pub visited_at: DateTime<Utc>,
}

/// One page of recent pages.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsVisitPage)]
pub struct VisitPage {
    pub items: Vec<Visit>,
    pub next_cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/docs/recent", operation_id = "docs.recent_list", tag = "docs",
    summary = "List the pages you visited or edited lately",
    description = "List the pages you visited or edited lately, newest first: each a page summary plus visited_at \
(the later of your last visit and your last edit). edited=true lists only pages you edited, by edit time; space \
limits it to one space (its key). Only pages you can view now are listed. Reading a page with docs.page_get \
records a visit unless visit=false. Paged with limit (1-200) and cursor. Was GET /me/recent in v0.1.",
    params(Paged, RecentFilter), responses((status = 200, body = VisitPage)))]
async fn recent_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(q): Query<Paged>,
    Query(f): Query<RecentFilter>,
) -> Result<Json<VisitPage>> {
    caller.read()?;
    let page = recent(&state, &caller, &q.list(), &f).await?;
    Ok(Json(VisitPage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

/// The caller's recent pages, keyset on (`visited_at`, id), newest first.
pub async fn recent(
    state: &AppState,
    c: &Caller,
    q: &ListQuery,
    f: &RecentFilter,
) -> Result<Page<Visit>> {
    let space = match f.space.as_deref() {
        Some(key) => Some(acl::space(state, c, key).await?.space_id),
        None => None,
    };
    let (at, after) = q.cursor_key::<(DateTime<Utc>, Uuid)>()?.unzip();
    let rows: Vec<(Uuid, DateTime<Utc>)> = sqlx::query_as(
        "SELECT r.id, r.at FROM ( \
           SELECT v.page_id AS id, \
                  CASE WHEN $5 THEN v.edited_at ELSE greatest(v.visited_at, v.edited_at) END AS at \
           FROM omz.docs_visits v JOIN omz.docs_pages p ON p.id = v.page_id \
           JOIN omz.docs_spaces s ON s.id = p.space_id \
           LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
           LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id \
           WHERE v.person_id = $1 AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
             AND ($3 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $1) \
             AND ($4::uuid IS NULL OR p.space_id = $4) AND (NOT $5 OR v.edited_at IS NOT NULL)) r \
         WHERE $6::timestamptz IS NULL OR (r.at, r.id) < ($6, $7::uuid) \
         ORDER BY r.at DESC, r.id DESC LIMIT $8",
    )
    .bind(c.person_id())
    .bind(c.keys())
    .bind(c.super_admin())
    .bind(space)
    .bind(f.edited.unwrap_or(false))
    .bind(at)
    .bind(after)
    .bind(q.fetch())
    .fetch_all(state.db()?.pool())
    .await?;
    let rows = Page::from_rows(rows, q, |r| (r.1, r.0))?;
    let ids: Vec<Uuid> = rows.items.iter().map(|r| r.0).collect();
    let mut pages: HashMap<Uuid, PageSummary> = page_reads::summaries(state, c, &ids, false)
        .await?
        .into_iter()
        .map(|p| (p.id, p))
        .collect();
    let items = rows
        .items
        .into_iter()
        .filter_map(|(id, at)| {
            pages.remove(&id).map(|page| Visit {
                page,
                visited_at: at,
            })
        })
        .collect();
    Ok(Page {
        items,
        next_cursor: rows.next_cursor,
    })
}

/// Records a visit (or, with `edited`, an edit) of `page` by `person`.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
pub async fn record(db: impl PgExecutor<'_>, person: Uuid, page: Uuid, edited: bool) -> Result<()> {
    sqlx::query(
        "INSERT INTO omz.docs_visits (person_id, page_id, edited_at) VALUES ($1, $2, CASE WHEN $3 THEN now() END) \
         ON CONFLICT (person_id, page_id) DO UPDATE SET \
           visited_at = CASE WHEN $3 THEN omz.docs_visits.visited_at ELSE now() END, \
           visits = omz.docs_visits.visits + CASE WHEN $3 THEN 0 ELSE 1 END, \
           edited_at = CASE WHEN $3 THEN now() ELSE omz.docs_visits.edited_at END",
    )
    .bind(person)
    .bind(page)
    .bind(edited)
    .execute(db)
    .await?;
    Ok(())
}

#[derive(OpenApi)]
#[openapi(paths(recent_list), components(schemas(Visit, VisitPage)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/recent", get(recent_list))
        .with_state(state)
}
