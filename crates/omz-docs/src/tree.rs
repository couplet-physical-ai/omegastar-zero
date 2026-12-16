//! `docs.page_list`: the visible page tree of a space, which the sidebar reads.
//! A hidden page's child hangs under its nearest visible ancestor, marked `detached`.
//! `tree_rev` and the `ETag` hash only what this caller sees.

use std::collections::HashMap;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{AppState, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::FromRow;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::acl::{self, SpaceAccess};
use crate::limits::{MAX_DEPTH, MAX_TREE_PAGES};

/// The space a tree belongs to.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsTreeSpace)]
pub struct TreeSpace {
    pub id: Uuid,
    pub key: String,
    pub name: String,
    pub icon: Option<String>,
    pub home_page_id: Option<Uuid>,
    pub my_level: Option<Level>,
}

/// One page of the tree.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[schema(as = DocsTreeNode)]
pub struct TreeNode {
    pub id: Uuid,
    pub parent_id: Option<Uuid>,
    pub position: String,
    pub title: String,
    pub icon: Option<String>,
    pub child_count: i64,
    pub restricted: bool,
    /// Its real parent is hidden from you; it hangs under the nearest visible ancestor.
    pub detached: bool,
    pub status: String,
}

/// A space's visible tree, whole.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsTree)]
pub struct Tree {
    pub space: TreeSpace,
    /// A hash of the tree as you see it (0..2^53): equal values mean the same tree.
    pub tree_rev: i64,
    /// Sorted by (`parent_id`, position).
    pub items: Vec<TreeNode>,
    /// Always null: the tree comes whole.
    pub next_cursor: Option<String>,
    /// True when the space holds more than the cap and the rest was left out.
    pub truncated: bool,
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct TreeQuery {
    /// `archived` also lists archived pages.
    pub include: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/tree", operation_id = "docs.page_list", tag = "docs",
    summary = "The page tree of a space",
    description = "The whole page tree of space key as you see it, in one answer: items sorted by (parent_id, \
position), each with id, parent_id, position, title, icon, child_count, restricted, status and detached (its real \
parent is hidden from you, so it hangs under the nearest page you can view). Archived pages only with \
include=archived. Not paged: next_cursor is always null, and the tree holds at most 20000 pages and 100 levels; \
past 20000 truncated is true and the rest is reached with docs.page_children. tree_rev and the ETag hash only what \
you see; send If-None-Match for 304.",
    params(TreeQuery, ("key" = String, Path)), responses((status = 200, body = Tree), (status = 304, description = "Not modified")))]
async fn page_list(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
    Query(q): Query<TreeQuery>,
    headers: HeaderMap,
) -> Result<Response> {
    caller.read()?;
    let a = acl::space(&state, &caller, &key).await?;
    let tree = build(
        &state,
        &caller,
        &a,
        q.include.as_deref() == Some("archived"),
    )
    .await?;
    let body = serde_json::to_vec(&tree)?;
    let tag = acl::etag(&[&body]);
    if acl::not_modified(&headers, &tag) {
        return Ok((StatusCode::NOT_MODIFIED, acl::cache_headers(&tag)).into_response());
    }
    Ok((acl::cache_headers(&tag), Json(tree)).into_response())
}

#[derive(FromRow)]
struct Row {
    id: Uuid,
    parent_id: Option<Uuid>,
    position: String,
    title: Option<String>,
    icon: Option<String>,
    restricted: bool,
    status: String,
    visible: bool,
}

/// The visible tree of space `a`.
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
pub async fn build(
    state: &AppState,
    c: &Caller,
    a: &SpaceAccess,
    include_archived: bool,
) -> Result<Tree> {
    let pool = state.db()?.pool();
    let mut rows: Vec<Row> = sqlx::query_as(
        "SELECT p.id, p.parent_id, p.position, \
                CASE WHEN $3 OR m.level IS NOT NULL THEN p.title END AS title, \
                CASE WHEN $3 OR m.level IS NOT NULL THEN p.icon END AS icon, \
                p.own_acl AS restricted, p.status, ($3 OR m.level IS NOT NULL) AS visible \
         FROM omz.docs_pages p LEFT JOIN omz.docs_acl_levels($2) m ON m.acl_id = p.acl_id \
         WHERE p.space_id = $1 AND p.deleted_at IS NULL AND ($4 OR p.status = 'current') \
         ORDER BY p.id LIMIT $5",
    )
    .bind(a.space_id)
    .bind(c.keys())
    .bind(a.sees_all)
    .bind(include_archived)
    .bind(
        i64::try_from(MAX_TREE_PAGES)
            .unwrap_or(i64::MAX)
            .saturating_add(1),
    )
    .fetch_all(pool)
    .await?;
    let truncated = rows.len() > MAX_TREE_PAGES;
    rows.truncate(MAX_TREE_PAGES);
    let (name, icon, home): (String, Option<String>, Option<Uuid>) =
        sqlx::query_as("SELECT name, icon, home_page_id FROM omz.docs_spaces WHERE id = $1")
            .bind(a.space_id)
            .fetch_one(pool)
            .await?;
    let home_page_id = home.filter(|h| rows.iter().any(|r| r.id == *h && r.visible));
    let space = TreeSpace {
        id: a.space_id,
        key: a.key.clone(),
        name,
        icon,
        home_page_id,
        my_level: a.level,
    };
    let items = arrange(rows);
    Ok(Tree {
        tree_rev: rev(&space, &items),
        space,
        items,
        next_cursor: None,
        truncated,
    })
}

/// 53 bits of a SHA-256 over the visible tree (exact in a JS number).
pub fn rev(space: &TreeSpace, nodes: &[TreeNode]) -> i64 {
    let mut h = Sha256::new();
    h.update(serde_json::to_vec(space).unwrap_or_default());
    h.update(serde_json::to_vec(nodes).unwrap_or_default());
    let digest = h.finalize();
    let mut first = [0u8; 8];
    for (to, from) in first.iter_mut().zip(digest.iter()) {
        *to = *from;
    }
    i64::from_le_bytes(first) & ((1 << 53) - 1)
}

fn arrange(rows: Vec<Row>) -> Vec<TreeNode> {
    let info: HashMap<Uuid, (Option<Uuid>, bool)> = rows
        .iter()
        .map(|r| (r.id, (r.parent_id, r.visible)))
        .collect();
    let mut nodes: Vec<TreeNode> = rows
        .into_iter()
        .filter(|r| r.visible)
        .map(|r| node(r, &info))
        .collect();
    let mut counts: HashMap<Uuid, i64> = HashMap::new();
    for n in &nodes {
        if let Some(p) = n.parent_id {
            *counts.entry(p).or_default() += 1;
        }
    }
    for n in &mut nodes {
        n.child_count = counts.get(&n.id).copied().unwrap_or(0);
    }
    nodes.sort_by(|a, b| (a.parent_id, &a.position, a.id).cmp(&(b.parent_id, &b.position, b.id)));
    nodes
}

fn node(r: Row, info: &HashMap<Uuid, (Option<Uuid>, bool)>) -> TreeNode {
    let parent = visible_ancestor(r.parent_id, info);
    TreeNode {
        id: r.id,
        detached: parent != r.parent_id,
        parent_id: parent,
        position: r.position,
        title: r.title.unwrap_or_default(),
        icon: r.icon,
        child_count: 0,
        restricted: r.restricted,
        status: r.status,
    }
}

fn visible_ancestor(
    mut cur: Option<Uuid>,
    info: &HashMap<Uuid, (Option<Uuid>, bool)>,
) -> Option<Uuid> {
    for _ in 0..=MAX_DEPTH {
        let id = cur?;
        let (parent, visible) = info.get(&id).copied()?;
        if visible {
            return Some(id);
        }
        cur = parent;
    }
    None
}

#[derive(OpenApi)]
#[openapi(paths(page_list), components(schemas(Tree, TreeNode, TreeSpace)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/spaces/{key}/tree", get(page_list))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Row, TreeSpace, arrange, rev};

    #[expect(
        clippy::fn_params_excessive_bools,
        reason = "independent switches of one query, named at each call"
    )]
    fn row(id: u128, parent: Option<u128>, position: &str, visible: bool) -> Row {
        Row {
            id: Uuid::from_u128(id),
            parent_id: parent.map(Uuid::from_u128),
            position: position.to_owned(),
            title: visible.then(|| format!("p{id}")),
            icon: None,
            restricted: !visible,
            status: "current".to_owned(),
            visible,
        }
    }

    #[test]
    fn hidden_pages_drop_out_and_their_children_reattach() {
        let nodes = arrange(vec![
            row(1, None, "a0", true),
            row(2, Some(1), "a0", false),
            row(3, Some(2), "a0", true),
            row(4, Some(1), "a1", true),
            row(5, None, "a1", false),
            row(6, Some(5), "a0", true),
        ]);
        let ids: Vec<u128> = nodes.iter().map(|n| n.id.as_u128()).collect();
        assert_eq!(ids, vec![1, 6, 3, 4]);
        let by = |id: u128| nodes.iter().find(|n| n.id.as_u128() == id).unwrap();
        assert_eq!(by(3).parent_id, Some(Uuid::from_u128(1)));
        assert!(by(3).detached);
        assert!(!by(4).detached);
        assert_eq!(by(6).parent_id, None);
        assert!(by(6).detached);
        assert_eq!(by(1).child_count, 2);
        assert_eq!(by(4).child_count, 0);
        let space = TreeSpace {
            id: Uuid::nil(),
            key: "ENG".to_owned(),
            name: "Eng".to_owned(),
            icon: None,
            home_page_id: None,
            my_level: None,
        };
        let r = rev(&space, &nodes);
        assert!((0..1_i64 << 53).contains(&r));
        let first: Vec<_> = nodes.iter().take(1).cloned().collect();
        assert_ne!(r, rev(&space, &first));
        assert_eq!(r, rev(&space, &nodes));
    }
}
