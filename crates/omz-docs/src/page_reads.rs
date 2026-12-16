//! Page lists every surface shares.
//! Summaries by id decide access in SQL and null hidden parents.
//! Children come in sibling order, ancestors skip hidden ones, and descendants form the visible tree.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Result};
use serde::{Deserialize, Serialize};
use sqlx::types::Json as SqlJson;
use sqlx::{FromRow, PgExecutor};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::acl;
use crate::error::page_not_found;
use crate::limits::{MAX_DEPTH, MAX_DESCENDANTS};
use crate::moves::lock::too_deep;

/// A person as lists show them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsPersonRef)]
pub struct PersonRef {
    pub id: Uuid,
    pub email: String,
    pub name: String,
    pub avatar_url: Option<String>,
}

/// A page named in a path or a list of links.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsPageRef)]
pub struct PageRef {
    pub id: Uuid,
    pub title: String,
    pub icon: Option<String>,
    pub space_key: String,
}

/// A page in lists. `parent_id` is null when the parent is hidden from you.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, ToSchema)]
#[schema(as = DocsPageSummary)]
pub struct PageSummary {
    pub id: Uuid,
    pub space_id: Uuid,
    pub space_key: String,
    pub parent_id: Option<Uuid>,
    pub position: String,
    pub title: String,
    pub icon: Option<String>,
    pub status: String,
    pub restricted: bool,
    pub child_count: i64,
    pub edited_at: DateTime<Utc>,
    pub updated_by: Option<PersonRef>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub excerpt: Option<String>,
}

#[derive(FromRow)]
struct SummaryRow {
    id: Uuid,
    space_id: Uuid,
    space_key: String,
    parent_id: Option<Uuid>,
    position: String,
    title: String,
    icon: Option<String>,
    status: String,
    restricted: bool,
    child_count: i64,
    edited_at: DateTime<Utc>,
    updated_by: Option<SqlJson<PersonRef>>,
    excerpt: String,
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
fn summary_of(r: SummaryRow, excerpt: bool) -> PageSummary {
    PageSummary {
        id: r.id,
        space_id: r.space_id,
        space_key: r.space_key,
        parent_id: r.parent_id,
        position: r.position,
        title: r.title,
        icon: r.icon,
        status: r.status,
        restricted: r.restricted,
        child_count: r.child_count,
        edited_at: r.edited_at,
        updated_by: r.updated_by.map(|j| j.0),
        excerpt: excerpt.then_some(r.excerpt),
    }
}

/// Summaries of the visible pages among `ids`, in the order of `ids`; trashed ones only when `trashed`.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
pub async fn summaries_on(
    db: impl PgExecutor<'_>,
    caller: &Caller,
    ids: &[Uuid],
    excerpt: bool,
    trashed: bool,
) -> Result<Vec<PageSummary>> {
    let rows: Vec<SummaryRow> = sqlx::query_as(
        "SELECT p.id, p.space_id, s.key AS space_key, \
                CASE WHEN pp.id IS NOT NULL AND ($2 OR pm.level IS NOT NULL OR coalesce(sl.level = 4, false)) \
                  THEN p.parent_id END AS parent_id, \
                p.position, p.title, p.icon, p.status, p.own_acl AS restricted, \
                (SELECT count(*) FROM omz.docs_pages k LEFT JOIN omz.docs_acl_levels($1) km ON km.acl_id = k.acl_id \
                 WHERE k.parent_id = p.id AND k.deleted_at IS NULL \
                   AND ($2 OR km.level IS NOT NULL OR coalesce(sl.level = 4, false))) AS child_count, \
                p.edited_at, omz.docs_person_json(p.updated_by) AS updated_by, \
                left(p.content_text, 200) AS excerpt \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id \
         LEFT JOIN omz.docs_pages pp ON pp.id = p.parent_id AND pp.deleted_at IS NULL \
         LEFT JOIN omz.docs_acl_levels($1) pm ON pm.acl_id = pp.acl_id \
         WHERE p.id = ANY($3) AND (p.deleted_at IS NULL OR $4) AND s.deleted_at IS NULL \
           AND (s.shared OR s.owner_id = $5) \
           AND ($2 OR m.level IS NOT NULL OR coalesce(sl.level = 4, false))",
    )
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(ids)
    .bind(trashed)
    .bind(caller.person_id())
    .fetch_all(db)
    .await?;
    let mut by_id: HashMap<Uuid, PageSummary> = rows
        .into_iter()
        .map(|r| (r.id, summary_of(r, excerpt)))
        .collect();
    Ok(ids.iter().filter_map(|id| by_id.remove(id)).collect())
}

/// Summaries of the visible, live pages among `ids`, in the order of `ids`.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
pub async fn summaries(
    state: &AppState,
    caller: &Caller,
    ids: &[Uuid],
    excerpt: bool,
) -> Result<Vec<PageSummary>> {
    summaries_on(state.db()?.pool(), caller, ids, excerpt, false).await
}

/// One visible page's summary (404 otherwise).
pub async fn summary(state: &AppState, caller: &Caller, id: Uuid) -> Result<PageSummary> {
    summaries(state, caller, &[id], false)
        .await?
        .pop()
        .ok_or_else(page_not_found)
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct Paged {
    /// Page size, 1 to 200 (default 50).
    pub limit: Option<u32>,
    /// The `next_cursor` of the previous answer.
    pub cursor: Option<String>,
}

impl Paged {
    pub fn list(&self) -> ListQuery {
        ListQuery {
            limit: self.limit,
            cursor: self.cursor.clone(),
        }
    }
}

/// One page of page summaries.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsPageSummaries)]
pub struct Summaries {
    pub items: Vec<PageSummary>,
    pub next_cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/children", operation_id = "docs.page_children", tag = "docs",
    summary = "List a page's children in sibling order",
    description = "List the children of page id that you can view, in sibling order (the order of the page tree), \
each a page summary with a 200-character excerpt, child_count and restricted. Paged: pass limit (1-200) and the \
next_cursor of the previous answer as cursor. Children you cannot view are left out. 404 not_found when the page \
is unknown, hidden from you or in the trash.",
    params(Paged, ("id" = Uuid, Path)), responses((status = 200, body = Summaries)))]
async fn page_children(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(q): Query<Paged>,
) -> Result<Json<Summaries>> {
    caller.read()?;
    children(&state, &caller, id, &q.list()).await.map(Json)
}

/// Visible children of `id` in sibling order, keyset on (position, id).
pub async fn children(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    q: &ListQuery,
) -> Result<Summaries> {
    let a = acl::page(state, caller, id).await?;
    let (pos, after) = q
        .cursor_key::<(String, Uuid)>()?
        .unwrap_or((String::new(), Uuid::nil()));
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT p.id, p.position FROM omz.docs_pages p \
         LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
         WHERE p.parent_id = $1 AND p.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL) \
           AND (p.position, p.id) > ($4 COLLATE \"C\", $5) \
         ORDER BY p.position, p.id LIMIT $6",
    )
    .bind(id)
    .bind(caller.keys())
    .bind(a.sees_all)
    .bind(pos)
    .bind(after)
    .bind(q.fetch())
    .fetch_all(state.db()?.pool())
    .await?;
    let page = Page::from_rows(rows, q, |r| (r.1.clone(), r.0))?;
    let ids: Vec<Uuid> = page.items.iter().map(|r| r.0).collect();
    Ok(Summaries {
        items: summaries(state, caller, &ids, true).await?,
        next_cursor: page.next_cursor,
    })
}

/// A page's path, root first.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsAncestors)]
pub struct Ancestors {
    /// Root first; ancestors you cannot view are skipped.
    pub items: Vec<PageRef>,
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/ancestors", operation_id = "docs.page_ancestors", tag = "docs",
    summary = "List a page's ancestors, root first",
    description = "List the ancestors of page id from the top of its space down to its parent (the breadcrumb), as \
items of {id, title, icon, space_key}. Ancestors you cannot view are skipped, never named. 404 not_found when the \
page is unknown, hidden from you or in the trash; 422 docs_tree_too_deep when the tree is broken.",
    params(("id" = Uuid, Path)), responses((status = 200, body = Ancestors)))]
async fn page_ancestors(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Json<Ancestors>> {
    caller.read()?;
    acl::page(&state, &caller, id).await?;
    Ok(Json(Ancestors {
        items: visible_ancestors(&state, &caller, id).await?,
    }))
}

#[derive(FromRow)]
struct AncestorRow {
    id: Uuid,
    space_key: String,
    depth: i32,
    visible: bool,
    title: Option<String>,
    icon: Option<String>,
}

/// Visible ancestors of `id`, root first (hidden ones carry no title out of SQL and are skipped).
pub async fn visible_ancestors(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
) -> Result<Vec<PageRef>> {
    let rows: Vec<AncestorRow> = sqlx::query_as(
        "WITH RECURSIVE up AS ( \
           SELECT p.parent_id AS id, 1 AS depth FROM omz.docs_pages p WHERE p.id = $1 \
           UNION ALL \
           SELECT p.parent_id, up.depth + 1 FROM omz.docs_pages p JOIN up ON p.id = up.id \
           WHERE p.parent_id IS NOT NULL AND up.depth < $4) \
         SELECT p.id, s.key AS space_key, up.depth, v.ok AS visible, \
                CASE WHEN v.ok THEN p.title END AS title, CASE WHEN v.ok THEN p.icon END AS icon \
         FROM up JOIN omz.docs_pages p ON p.id = up.id JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($2) sl ON sl.acl_id = s.acl_id \
         CROSS JOIN LATERAL (SELECT p.deleted_at IS NULL \
                               AND ($3 OR m.level IS NOT NULL OR coalesce(sl.level = 4, false)) AS ok) v \
         ORDER BY up.depth DESC",
    )
    .bind(id)
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(MAX_DEPTH)
    .fetch_all(state.db()?.pool())
    .await?;
    if rows.iter().any(|r| r.depth >= MAX_DEPTH) {
        return Err(too_deep());
    }
    Ok(rows
        .into_iter()
        .filter(|r| r.visible)
        .map(|r| PageRef {
            id: r.id,
            title: r.title.unwrap_or_default(),
            icon: r.icon,
            space_key: r.space_key,
        })
        .collect())
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct DepthQuery {
    /// Levels below the page, 1 to 5 (default 1).
    pub depth: Option<i32>,
}

/// A node of the descendants tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[schema(as = DocsChildNode)]
pub struct ChildNode {
    pub id: Uuid,
    pub title: String,
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(no_recursion)]
    pub children: Option<Vec<ChildNode>>,
}

/// The visible tree below a page.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsDescendants)]
pub struct Descendants {
    pub items: Vec<ChildNode>,
    /// Always null: the answer is capped at 500 nodes instead (see `truncated`).
    pub next_cursor: Option<String>,
    pub truncated: bool,
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/descendants", operation_id = "docs.page_descendants",
    tag = "docs", summary = "The visible page tree below a page",
    description = "The pages below page id that you can view, nested to depth levels (1-5, default 1), each \
{id, title, icon, children}. A page you cannot view hides its whole subtree. At most 500 nodes: truncated is true \
when more exist and next_cursor is always null (read deeper parts with another call on a child). 404 not_found \
when the page is unknown, hidden from you or in the trash.",
    params(DepthQuery, ("id" = Uuid, Path)), responses((status = 200, body = Descendants)))]
async fn page_descendants(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(q): Query<DepthQuery>,
) -> Result<Json<Descendants>> {
    caller.read()?;
    let a = acl::page(&state, &caller, id).await?;
    let rows: Vec<(Uuid, Option<Uuid>, String, Option<String>)> = sqlx::query_as(
        "WITH RECURSIVE down AS ( \
           SELECT p.id, p.parent_id, p.position, p.title, p.icon, 1 AS depth FROM omz.docs_pages p \
           LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
           WHERE p.parent_id = $1 AND p.deleted_at IS NULL AND ($3 OR m.level IS NOT NULL) \
           UNION ALL \
           SELECT p.id, p.parent_id, p.position, p.title, p.icon, down.depth + 1 FROM omz.docs_pages p \
           JOIN down ON p.parent_id = down.id \
           LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
           WHERE p.deleted_at IS NULL AND down.depth < $4 AND ($3 OR m.level IS NOT NULL)) \
         SELECT id, parent_id, title, icon FROM down ORDER BY depth, position, id LIMIT $5",
    )
    .bind(id)
    .bind(caller.keys())
    .bind(a.sees_all)
    .bind(q.depth.unwrap_or(1).clamp(1, 5))
    .bind(i64::try_from(MAX_DESCENDANTS + 1).unwrap_or(i64::MAX))
    .fetch_all(state.db()?.pool())
    .await?;
    let truncated = rows.len() > MAX_DESCENDANTS;
    let flat = rows
        .into_iter()
        .take(MAX_DESCENDANTS)
        .map(|(id, parent, title, icon)| {
            (
                id,
                parent,
                ChildNode {
                    id,
                    title,
                    icon,
                    children: None,
                },
            )
        })
        .collect();
    Ok(Json(Descendants {
        items: nest(id, flat),
        next_cursor: None,
        truncated,
    }))
}

/// The nested tree from (id, parent, node) rows already in display order.
pub fn nest(root: Uuid, flat: Vec<(Uuid, Option<Uuid>, ChildNode)>) -> Vec<ChildNode> {
    let mut kids: HashMap<Uuid, Vec<ChildNode>> = HashMap::new();
    let order: Vec<(Uuid, Option<Uuid>)> = flat.iter().map(|(id, p, _)| (*id, *p)).collect();
    let mut nodes: HashMap<Uuid, ChildNode> = flat.into_iter().map(|(id, _, n)| (id, n)).collect();
    for (id, parent) in order.iter().rev() {
        let Some(mut node) = nodes.remove(id) else {
            continue;
        };
        node.children = kids.remove(id).map(|mut v| {
            v.reverse();
            v
        });
        kids.entry(parent.unwrap_or(root)).or_default().push(node);
    }
    let mut top = kids.remove(&root).unwrap_or_default();
    top.reverse();
    top
}

#[derive(OpenApi)]
#[openapi(
    paths(page_children, page_ancestors, page_descendants),
    components(schemas(
        PersonRef,
        PageRef,
        PageSummary,
        Summaries,
        Ancestors,
        ChildNode,
        Descendants
    ))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/children", get(page_children))
        .route("/api/v1/docs/pages/{id}/ancestors", get(page_ancestors))
        .route("/api/v1/docs/pages/{id}/descendants", get(page_descendants))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{ChildNode, nest};

    fn n(id: u128) -> ChildNode {
        ChildNode {
            id: Uuid::from_u128(id),
            title: id.to_string(),
            icon: None,
            children: None,
        }
    }

    #[test]
    fn rows_in_display_order_nest_under_their_parents() {
        let root = Uuid::from_u128(1);
        let rows = vec![
            (Uuid::from_u128(2), Some(root), n(2)),
            (Uuid::from_u128(3), Some(root), n(3)),
            (Uuid::from_u128(4), Some(Uuid::from_u128(2)), n(4)),
            (Uuid::from_u128(5), Some(Uuid::from_u128(2)), n(5)),
            (Uuid::from_u128(6), None, n(6)),
        ];
        let tree = nest(root, rows);
        let ids: Vec<u128> = tree.iter().map(|c| c.id.as_u128()).collect();
        assert_eq!(ids, vec![2, 3, 6]);
        let first = tree.first().unwrap();
        let kids: Vec<u128> = first
            .children
            .as_ref()
            .unwrap()
            .iter()
            .map(|c| c.id.as_u128())
            .collect();
        assert_eq!(kids, vec![4, 5]);
        assert!(tree.iter().skip(1).all(|n| n.children.is_none()));
        assert_eq!(nest(root, Vec::new()).len(), 0);
    }
}
