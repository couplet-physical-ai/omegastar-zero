//! The trash: a trashed page and the live subtree trashed with it form one group (`trash_root`), restored together
//! (former grants pinned when the landing place is wider) or deleted forever (ids retired).

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::FromRow;
use sqlx::types::Json as SqlJson;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::acl::{self, PageAccess};
use crate::db::{self, Tx};
use crate::error::page_not_found;
use crate::events;
use crate::moves::lock::{self, BULK_TIMEOUT, Below, TREE_WRITE_TIMEOUT, begin_page, bound, busy};
use crate::moves::{self, Placed, Placement, slot};
use crate::page_reads::{self, PageSummary, Paged, PersonRef};

/// A page sent to the trash.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsTrashed)]
pub struct Trashed {
    pub id: Uuid,
    pub deleted_at: DateTime<Utc>,
    /// Pages of the group that you can view (the page itself included).
    pub trashed: i64,
}

/// Options of a restore.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsRestoreIn)]
pub struct RestoreIn {
    /// Page admins: take the landing place's access even when it is wider.
    pub inherit: Option<bool>,
}

fn not_trashed() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_not_trashed",
        message: "that page is not in the trash".to_owned(),
        hint: "Move it to the trash first (docs.page_trash); only trashed pages are restored or deleted forever.",
    }
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}", operation_id = "docs.page_trash", tag = "docs",
    summary = "Move a page and its subtree to the trash",
    description = "Move page id and every live page under it to the trash as one group (edit on the page). They \
disappear from the tree, search and lists, and come back together with docs.trash_restore; docs.trash_purge \
deletes them forever. trashed counts the group's pages you can view. 404 not_found when the page is unknown, \
hidden or already in the trash; 503 docs_tree_busy (retry).",
    params(("id" = Uuid, Path)), responses((status = 200, body = Trashed)))]
pub(crate) async fn page_trash(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Trashed>> {
    caller.write()?;
    commit_trash(&state, &caller, id)
        .await
        .map_err(busy)
        .map(Json)
}

async fn commit_trash(state: &AppState, c: &Caller, id: Uuid) -> Result<Trashed> {
    let (mut tx, a) = begin_page(state, c, id, None).await?;
    let a = acl::untrashed(a)?;
    a.require(Level::Edit)?;
    let ids = lock::down(&mut tx, id, Below::Live).await?.ids;
    let visible: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.docs_pages p LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
         WHERE p.id = ANY($1) AND ($3 OR m.level IS NOT NULL)",
    )
    .bind(&ids)
    .bind(c.keys())
    .bind(a.sees_all)
    .fetch_one(&mut *tx)
    .await?;
    bound(&mut tx, BULK_TIMEOUT).await?;
    let at: DateTime<Utc> = sqlx::query_scalar(
        "WITH t AS (UPDATE omz.docs_pages SET deleted_at = now(), deleted_by = $2, trash_root = $1 \
                    WHERE id = ANY($3) RETURNING deleted_at) SELECT coalesce(max(deleted_at), now()) FROM t",
    )
    .bind(id)
    .bind(c.person_id())
    .bind(&ids)
    .fetch_one(&mut *tx)
    .await?;
    bound(&mut tx, TREE_WRITE_TIMEOUT).await?;
    let mut data = Map::new();
    data.insert("pages".to_owned(), Value::from(ids.len()));
    db::audit(&mut tx, c, "docs.page_trashed", &format!("page:{id}"), data).await?;
    tx.commit().await?;
    events::publish_tree(state, a.space_id, Some(id), "trashed").await;
    Ok(Trashed {
        id,
        deleted_at: at,
        trashed: visible,
    })
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/restore", operation_id = "docs.trash_restore", tag = "docs",
    summary = "Restore a trashed page with the pages trashed with it",
    description = "Bring page id back from the trash with the whole group trashed with it (edit on the group's \
root). It returns to its old parent when that is live, else to the top level of its space (last). When the landing \
place would let more people read it, its former grants are pinned on it (access_pinned true); a page admin may \
send inherit: true to take the landing place's access instead. 409 docs_not_trashed for a live page; 404 \
not_found when unknown or hidden. Was POST /trash/{id}/restore in v0.1.",
    params(("id" = Uuid, Path)), request_body(content = RestoreIn, description = "Optional"),
    responses((status = 200, body = Placed)))]
async fn trash_restore(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    body: Option<Json<RestoreIn>>,
) -> Result<Json<Placed>> {
    caller.write()?;
    let inherit = body.and_then(|b| b.0.inherit).unwrap_or(false);
    let (root, access_pinned) = commit_restore(&state, &caller, id, inherit)
        .await
        .map_err(busy)?;
    Ok(Json(Placed {
        page: page_reads::summary(&state, &caller, root).await?,
        access_pinned,
    }))
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
async fn commit_restore(
    state: &AppState,
    c: &Caller,
    id: Uuid,
    inherit: bool,
) -> Result<(Uuid, bool)> {
    let (mut tx, a) = begin_page(state, c, id, None).await?;
    let ra = group_root(&mut tx, c, &a).await?;
    let at = landing(&mut tx, c, &ra).await?;
    let group: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM omz.docs_pages WHERE trash_root = $1")
            .bind(ra.page_id)
            .fetch_all(&mut *tx)
            .await?;
    let access = moves::plan(&mut tx, c, &ra, &at, &group, inherit).await?;
    bound(&mut tx, BULK_TIMEOUT).await?;
    let n = sqlx::query(
        "UPDATE omz.docs_pages SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1",
    )
    .bind(ra.page_id)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    bound(&mut tx, TREE_WRITE_TIMEOUT).await?;
    moves::apply(&mut tx, c, ra.page_id, access).await?;
    let mut data = Map::new();
    data.insert("pages".to_owned(), Value::from(n));
    data.insert("pinned".to_owned(), Value::Bool(access.pinned()));
    db::audit(
        &mut tx,
        c,
        "docs.page_restored",
        &format!("page:{}", ra.page_id),
        data,
    )
    .await?;
    tx.commit().await?;
    events::publish_tree(state, at.space_id, Some(ra.page_id), "restored").await;
    Ok((ra.page_id, access.pinned()))
}

async fn group_root(tx: &mut Tx, c: &Caller, a: &PageAccess) -> Result<PageAccess> {
    if !a.trashed {
        return Err(not_trashed());
    }
    let root: Option<Uuid> =
        sqlx::query_scalar("SELECT trash_root FROM omz.docs_pages WHERE id = $1")
            .bind(a.page_id)
            .fetch_one(&mut **tx)
            .await?;
    let root = root.ok_or_else(not_trashed)?;
    let ra = acl::page_any_in(tx, c, root).await.map_err(|e| {
        if matches!(e, Error::NotFound { .. }) {
            page_not_found()
        } else {
            e
        }
    })?;
    ra.require(Level::Edit)?;
    Ok(ra)
}

async fn landing(tx: &mut Tx, c: &Caller, ra: &PageAccess) -> Result<Placement> {
    let parent: Option<(Uuid, Uuid)> = sqlx::query_as(
        "SELECT id, acl_id FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(ra.parent_id)
    .fetch_optional(&mut **tx)
    .await?;
    if let Some((id, acl_id)) = parent {
        return Ok(Placement {
            space_id: ra.space_id,
            space_key: ra.space_key.clone(),
            parent_id: Some(id),
            acl_id,
        });
    }
    let space_acl: Uuid = sqlx::query_scalar("SELECT acl_id FROM omz.docs_spaces WHERE id = $1")
        .bind(ra.space_id)
        .fetch_one(&mut **tx)
        .await?;
    let at = Placement {
        space_id: ra.space_id,
        space_key: ra.space_key.clone(),
        parent_id: None,
        acl_id: space_acl,
    };
    let pos = slot(tx, c, &at, (None, None), Some(ra.page_id)).await?;
    sqlx::query("UPDATE omz.docs_pages SET parent_id = NULL, position = $2 WHERE id = $1")
        .bind(ra.page_id)
        .bind(pos)
        .execute(&mut **tx)
        .await?;
    Ok(at)
}

#[utoipa::path(delete, path = "/api/v1/docs/pages/{id}/forever", operation_id = "docs.trash_purge", tag = "docs",
    summary = "Delete a trashed page and its subtree forever",
    description = "Delete trashed page id and every page under it forever (admin on the page): content, history, \
comments and attachments go, and the page ids are retired so a stale link or a retried create never lands on a new \
page (docs.page_create answers 409 docs_id_retired). Only trashed pages: 409 docs_not_trashed otherwise, also when \
a live page still sits under it. Cannot be undone. Was POST /trash/{id}/purge in v0.1.",
    params(("id" = Uuid, Path)), responses((status = 204)))]
async fn trash_purge(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    caller.write()?;
    commit_purge(&state, &caller, id).await.map_err(busy)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn commit_purge(state: &AppState, c: &Caller, id: Uuid) -> Result<()> {
    let (mut tx, a) = begin_page(state, c, id, None).await?;
    if !a.trashed {
        return Err(not_trashed());
    }
    a.require(Level::Admin)?;
    let all = lock::down(&mut tx, id, Below::All).await?.ids;
    let viewers = purge_viewers(&mut tx, id).await?;
    let live: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM omz.docs_pages WHERE id = ANY($1) AND deleted_at IS NULL",
    )
    .bind(&all)
    .fetch_one(&mut *tx)
    .await?;
    if live > 0 {
        return Err(not_trashed());
    }
    sqlx::query("UPDATE omz.docs_spaces SET home_page_id = NULL WHERE home_page_id = ANY($1)")
        .bind(&all)
        .execute(&mut *tx)
        .await?;
    bound(&mut tx, BULK_TIMEOUT).await?;
    sqlx::query("DELETE FROM omz.docs_pages WHERE id = ANY($1)")
        .bind(&all)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO omz.docs_purged_page_ids (id) SELECT unnest($1::uuid[]) ON CONFLICT DO NOTHING")
        .bind(&all)
        .execute(&mut *tx)
        .await?;
    bound(&mut tx, TREE_WRITE_TIMEOUT).await?;
    let mut data = Map::new();
    data.insert("pages".to_owned(), Value::from(all.len()));
    db::audit(&mut tx, c, "docs.page_purged", &format!("page:{id}"), data).await?;
    tx.commit().await?;
    events::publish_purged(state, a.space_id, id, viewers).await;
    Ok(())
}

// Who may hear the purge, read before the delete: a grant of view or more on the page's ACL, or a space admin.
async fn purge_viewers(tx: &mut Tx, id: Uuid) -> Result<Vec<String>> {
    Ok(sqlx::query_scalar(
        "SELECT DISTINCT g.principal FROM omz.docs_pages p \
         JOIN omz.docs_spaces s ON s.id = p.space_id AND s.deleted_at IS NULL \
         JOIN omz.docs_acl_grants g ON g.acl_id = p.acl_id OR (g.acl_id = s.acl_id AND g.level = $2) \
         WHERE p.id = $1 AND g.level >= $3",
    )
    .bind(id)
    .bind(Level::Admin.rank())
    .bind(Level::View.rank())
    .fetch_all(&mut **tx)
    .await?)
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct TrashFilter {
    /// Space key (required unless you are a server admin).
    pub space: Option<String>,
}

/// A trash group's root page.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsTrashItem)]
pub struct TrashItem {
    #[serde(flatten)]
    pub page: PageSummary,
    pub deleted_at: DateTime<Utc>,
    pub deleted_by: Option<PersonRef>,
    /// Other pages of the group that you can view (they come back with it).
    pub descendants: i64,
}

/// One page of the trash.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsTrashPage)]
pub struct TrashPage {
    pub items: Vec<TrashItem>,
    pub next_cursor: Option<String>,
}

#[derive(FromRow)]
struct Row {
    id: Uuid,
    deleted_at: DateTime<Utc>,
    deleted_by: Option<SqlJson<PersonRef>>,
    descendants: i64,
}

#[utoipa::path(get, path = "/api/v1/docs/trash", operation_id = "docs.trash_list", tag = "docs",
    summary = "List a space's trash",
    description = "List the trash groups of space (its key; required unless you are a server admin, who may list \
every space) whose root page you can view, newest first: the root's summary, deleted_at, deleted_by and \
descendants (the group's other pages you can view, which come back with it). Paged with limit (1-200) and cursor. \
400 docs_space_required without space.",
    params(Paged, TrashFilter), responses((status = 200, body = TrashPage)))]
async fn trash_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(q): Query<Paged>,
    Query(f): Query<TrashFilter>,
) -> Result<Json<TrashPage>> {
    caller.read()?;
    let page = list(&state, &caller, &q.list(), &f).await?;
    Ok(Json(TrashPage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

/// Trash groups, keyset on (`deleted_at`, id), newest first.
pub async fn list(
    state: &AppState,
    c: &Caller,
    q: &ListQuery,
    f: &TrashFilter,
) -> Result<Page<TrashItem>> {
    let space = match f.space.as_deref() {
        Some(key) => Some(acl::space(state, c, key).await?.space_id),
        None if c.super_admin() => None,
        None => {
            return Err(Error::BadRequest {
                code: "docs_space_required",
                message: "add ?space=<key>: the trash is listed per space".to_owned(),
            });
        }
    };
    let (at, after) = q.cursor_key::<(DateTime<Utc>, Uuid)>()?.unzip();
    let rows: Vec<Row> = sqlx::query_as(
        "SELECT p.id, p.deleted_at, omz.docs_person_json(p.deleted_by) AS deleted_by, \
                (SELECT count(*) FROM omz.docs_pages d LEFT JOIN omz.docs_acl_levels($1) dm ON dm.acl_id = d.acl_id \
                 WHERE d.trash_root = p.id AND d.id <> p.id AND ($2 OR dm.level IS NOT NULL OR sl.level = 4)) \
                  AS descendants \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id \
         WHERE p.trash_root = p.id AND s.deleted_at IS NULL AND ($3::uuid IS NULL OR p.space_id = $3) \
           AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $7) \
           AND ($4::timestamptz IS NULL OR (p.deleted_at, p.id) < ($4, $5::uuid)) \
         ORDER BY p.deleted_at DESC, p.id DESC LIMIT $6",
    )
    .bind(c.keys())
    .bind(c.super_admin())
    .bind(space)
    .bind(at)
    .bind(after)
    .bind(q.fetch())
    .bind(c.person_id())
    .fetch_all(state.db()?.pool())
    .await?;
    let rows = Page::from_rows(rows, q, |r| (r.deleted_at, r.id))?;
    let ids: Vec<Uuid> = rows.items.iter().map(|r| r.id).collect();
    let mut pages: HashMap<Uuid, PageSummary> =
        page_reads::summaries_on(state.db()?.pool(), c, &ids, false, true)
            .await?
            .into_iter()
            .map(|p| (p.id, p))
            .collect();
    let items = rows
        .items
        .into_iter()
        .filter_map(|r| {
            pages.remove(&r.id).map(|page| TrashItem {
                page,
                deleted_at: r.deleted_at,
                deleted_by: r.deleted_by.map(|j| j.0),
                descendants: r.descendants,
            })
        })
        .collect();
    Ok(Page {
        items,
        next_cursor: rows.next_cursor,
    })
}

#[derive(OpenApi)]
#[openapi(
    paths(page_trash, trash_restore, trash_purge, trash_list),
    components(schemas(Trashed, RestoreIn, TrashItem, TrashPage))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/restore", post(trash_restore))
        .route("/api/v1/docs/pages/{id}/forever", delete(trash_purge))
        .route("/api/v1/docs/trash", get(trash_list))
        .with_state(state)
}
