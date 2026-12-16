//! Watching pages and spaces. Watchers hear about new comment threads on a page and about edits by others,
//! coalesced to one unread `docs.watch` notification per page.

use axum::Json;
use axum::extract::{Path, State};
use omz_core::{AppState, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, json};
use utoipa::ToSchema;
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::{self, acl};
use crate::m3::notify::{self, Kind, Outgoing};

/// Whether you watch the target now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsWatchOut)]
pub struct WatchOut {
    pub watching: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Target {
    Page,
    Space,
}

impl Target {
    fn as_str(self) -> &'static str {
        match self {
            Self::Page => "page",
            Self::Space => "space",
        }
    }
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/watch", operation_id = "docs.page_watch", tag = "docs",
    summary = "Watch a page",
    description = "Start watching a page you can view: you are notified of new comment threads on it and of edits \
by others (one unread notification per page until you read it). Watching again changes nothing. Returns \
{watching: true}.",
    params(("id" = Uuid, Path)),
    responses((status = 200, body = WatchOut), (status = 404, description = "No such page you can view")))]
pub async fn page_watch(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<WatchOut>> {
    caller.read()?;
    acl::page(&state, &caller, id).await?;
    set(
        &state,
        &caller,
        Target::Page,
        id,
        WatchOut { watching: true },
    )
    .await
    .map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}/watch", operation_id = "docs.page_unwatch", tag = "docs",
    summary = "Stop watching a page",
    description = "Stop watching a page you can view. Watching its space still tells you about it. Returns \
{watching: false}; unwatching a page you do not watch changes nothing.",
    params(("id" = Uuid, Path)),
    responses((status = 200, body = WatchOut), (status = 404, description = "No such page you can view")))]
pub async fn page_unwatch(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<WatchOut>> {
    caller.read()?;
    acl::page(&state, &caller, id).await?;
    set(
        &state,
        &caller,
        Target::Page,
        id,
        WatchOut { watching: false },
    )
    .await
    .map(Json)
}

#[utoipa::path(put, path = "/api/v1/docs/spaces/{key}/watch", operation_id = "docs.space_watch", tag = "docs",
    summary = "Watch a space",
    description = "Start watching a space you can open: you hear about new comment threads and edits by others on \
every page of it you can view. Watching again changes nothing. Returns {watching: true}.",
    params(("key" = String, Path)),
    responses((status = 200, body = WatchOut), (status = 404, description = "No such space you can open")))]
pub async fn space_watch(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
) -> Result<Json<WatchOut>> {
    caller.read()?;
    let space = acl::space(&state, &caller, &key).await?;
    set(
        &state,
        &caller,
        Target::Space,
        space.space_id,
        WatchOut { watching: true },
    )
    .await
    .map(Json)
}

#[utoipa::path(delete, path = "/api/v1/docs/spaces/{key}/watch", operation_id = "docs.space_unwatch", tag = "docs",
    summary = "Stop watching a space",
    description = "Stop watching a space you can open; pages you watch on their own stay watched. Returns \
{watching: false}.",
    params(("key" = String, Path)),
    responses((status = 200, body = WatchOut), (status = 404, description = "No such space you can open")))]
pub async fn space_unwatch(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
) -> Result<Json<WatchOut>> {
    caller.read()?;
    let space = acl::space(&state, &caller, &key).await?;
    set(
        &state,
        &caller,
        Target::Space,
        space.space_id,
        WatchOut { watching: false },
    )
    .await
    .map(Json)
}

async fn set(
    state: &AppState,
    caller: &Caller,
    target: Target,
    id: Uuid,
    want: WatchOut,
) -> Result<WatchOut> {
    let mut tx = db::begin(state).await?;
    let changed = if want.watching {
        sqlx::query(
            "INSERT INTO omz.docs_watchers (person_id, target_kind, target_id) VALUES ($1, $2, $3) \
             ON CONFLICT DO NOTHING",
        )
    } else {
        sqlx::query("DELETE FROM omz.docs_watchers WHERE person_id = $1 AND target_kind = $2 AND target_id = $3")
    }
    .bind(caller.person_id())
    .bind(target.as_str())
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if changed.rows_affected() > 0 {
        let action = if want.watching {
            "doc_watch.added"
        } else {
            "doc_watch.removed"
        };
        db::audit(
            &mut tx,
            caller,
            action,
            &format!("{}:{id}", target.as_str()),
            Map::new(),
        )
        .await?;
    }
    tx.commit().await?;
    Ok(want)
}

/// The people watching `page` or its space, each once.
pub async fn page_watchers(state: &AppState, page: Uuid) -> Result<Vec<Uuid>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT w.person_id FROM omz.docs_watchers w JOIN omz.docs_pages p ON p.id = $1 \
         WHERE (w.target_kind = 'page' AND w.target_id = p.id) \
            OR (w.target_kind = 'space' AND w.target_id = p.space_id) \
         ORDER BY w.person_id",
    )
    .bind(page)
    .fetch_all(state.db()?.pool())
    .await?)
}

/// After `caller` saved `page`: its watchers who can view it hear about the edit,
/// except those still holding an unread `docs.watch` notification for the page. Returns how many were told.
pub async fn page_edited(state: &AppState, caller: &Caller, page: Uuid) -> Result<usize> {
    let watchers = page_watchers(state, page).await?;
    let waiting: Vec<Uuid> = sqlx::query_scalar(
        "SELECT DISTINCT person_id FROM omz.notify_inbox \
         WHERE person_id = ANY($1) AND kind = 'docs.watch' AND read_at IS NULL AND data ->> 'page_id' = $2",
    )
    .bind(&watchers)
    .bind(page.to_string())
    .fetch_all(state.db()?.pool())
    .await?;
    let items = watchers
        .into_iter()
        .filter(|person| !waiting.contains(person))
        .map(|person| {
            let mut item = Outgoing::new(person, Kind::WatchUpdate, page);
            item.data.insert("edited".to_owned(), json!(true));
            item
        })
        .collect();
    notify::send(state, caller, items).await
}
