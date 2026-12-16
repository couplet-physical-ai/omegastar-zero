//! Quick find for the command palette and the page link picker.
//! It matches titles only, by prefix, by substring, and with `pg_trgm` by typo, over the pages the caller can view.
//! A hidden parent gives no title.

use axum::Json;
use axum::extract::{Query, State};
use chrono::{DateTime, Utc};
use omz_core::{AppState, Result};
use serde::Serialize;
use sqlx::{AssertSqlSafe, FromRow};
use utoipa::ToSchema;
use uuid::Uuid;

use super::{QuickQuery, Trigrams};
use crate::caller::Caller;
use crate::principals::like_escape;

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema, FromRow)]
pub struct QuickHit {
    pub id: Uuid,
    pub title: String,
    pub icon: Option<String>,
    pub space_key: String,
    pub space_name: String,
    /// Null when the page is top level or its parent is hidden from you
    pub parent_title: Option<String>,
    pub edited_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Quick {
    pub items: Vec<QuickHit>,
}

#[utoipa::path(get, path = "/api/v1/docs/search/quick", operation_id = "docs.quick_find", tag = "docs",
    summary = "Find pages you can view by part of their title",
    description = "Title-only find for pickers and the command palette: prefix matches first, then titles containing \
q, then (with pg_trgm) titles within a typo of it, then the latest edited. Blank q lists the latest edited pages. space limits it to one space key; limit is 1 to 20 (default 10). Returns items \
(id, title, icon, space_key, space_name, parent_title (null when the parent is hidden from you), edited_at); this \
list has no cursor. Hidden pages never match. Writes nothing. For full text, filters and paging use docs.search.",
    params(QuickQuery),
    responses((status = 200, body = Quick)))]
pub(super) async fn quick_get(
    State(state): State<AppState>,
    caller: Caller,
    Query(query): Query<QuickQuery>,
) -> Result<Json<Quick>> {
    caller.read()?;
    quick(&state, &caller, &query).await.map(Json)
}

pub(super) async fn quick_alias(
    state: State<AppState>,
    caller: Caller,
    query: Query<QuickQuery>,
) -> Result<Json<Quick>> {
    quick_get(state, caller, query).await
}

/// The find behind `GET /api/v1/docs/search/quick`.
pub(crate) async fn quick(state: &AppState, caller: &Caller, query: &QuickQuery) -> Result<Quick> {
    let mut conn = state.db()?.pool().acquire().await?;
    let raw = query.q.as_deref().map_or_default(str::trim);
    let (typo, likeness) = match Trigrams::detect(&mut conn).await? {
        Trigrams::Schema(s) => (
            format!("$1 OPERATOR({s}.<%) p.title"),
            format!("{s}.word_similarity($1, p.title)"),
        ),
        Trigrams::Ilike => ("false".to_owned(), "0::float8".to_owned()),
    };
    let sql = format!(
        "SELECT p.id, p.title, p.icon, s.key AS space_key, s.name AS space_name, \
                CASE WHEN $3 OR pm.level IS NOT NULL OR sl.level = 4 THEN pp.title END AS parent_title, p.edited_at \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id \
         LEFT JOIN omz.docs_pages pp ON pp.id = p.parent_id AND pp.deleted_at IS NULL \
         LEFT JOIN omz.docs_acl_levels($2) pm ON pm.acl_id = pp.acl_id \
         WHERE p.deleted_at IS NULL AND s.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL OR sl.level = 4) \
           AND (s.shared OR s.owner_id = $7) AND ($4::text IS NULL OR s.key = $4) \
           AND ($1 = '' OR p.title ILIKE '%' || $5 || '%' OR {typo}) \
         ORDER BY ($1 <> '' AND p.title ILIKE $5 || '%') DESC, ($1 <> '' AND p.title ILIKE '%' || $5 || '%') DESC, \
                  {likeness} DESC, p.status = 'current' DESC, p.edited_at DESC, p.id DESC \
         LIMIT $6"
    );
    let items = sqlx::query_as(AssertSqlSafe(sql))
        .bind(raw)
        .bind(caller.keys())
        .bind(caller.super_admin())
        .bind(query.space.as_deref())
        .bind(like_escape(raw))
        .bind(query.limit.unwrap_or(10).clamp(1, 20))
        .bind(caller.person_id())
        .fetch_all(&mut *conn)
        .await?;
    Ok(Quick { items })
}
