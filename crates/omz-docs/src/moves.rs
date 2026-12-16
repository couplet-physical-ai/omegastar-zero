//! Structure changes: sibling slots among the pages you can view, and moves of a page with its subtree.
//! A move that would widen who can read a page pins its former grants on it (`access_pinned`),
//! unless an admin asks to inherit.

pub mod lock;
pub mod position;

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::post;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::FromRow;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::acl::{self, PageAccess, SpaceAccess};
use crate::db::{self, Tx};
use crate::error::{level_required, page_not_found};
use crate::events;
use crate::page_reads::{self, PageSummary};
use lock::{BULK_TIMEOUT, Below, TREE_WRITE_TIMEOUT, begin_page, bound, busy, tree_busy};

/// Longest sibling key a page row holds.
const MAX_KEY: usize = 128;
/// Most siblings one renumber rewrites; a larger parent refuses the slot.
pub const RENUMBER_MAX: i64 = 5_000;

/// Where a page goes: a space, a parent (None = top level) and the access list it would inherit there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Placement {
    pub space_id: Uuid,
    pub space_key: String,
    pub parent_id: Option<Uuid>,
    pub acl_id: Uuid,
}

/// The place under `parent` (None: the top) of space `space`, read inside `tx`; needs edit there.
pub async fn placement_in(
    tx: &mut Tx,
    caller: &Caller,
    space: &SpaceAccess,
    parent: Option<Uuid>,
) -> Result<Placement> {
    let Some(parent) = parent else {
        space.require(Level::Edit)?;
        return Ok(Placement {
            space_id: space.space_id,
            space_key: space.key.clone(),
            parent_id: None,
            acl_id: space.acl_id,
        });
    };
    let p = acl::page_in(tx, caller, parent).await?;
    if p.space_id != space.space_id {
        return Err(Error::BadRequest {
            code: "docs_parent_elsewhere",
            message: "parent_id names a page of another space".to_owned(),
        });
    }
    p.require(Level::Edit)?;
    Ok(Placement {
        space_id: p.space_id,
        space_key: p.space_key,
        parent_id: Some(parent),
        acl_id: p.acl_id,
    })
}

fn no_slot() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_position_unavailable",
        message: "no position fits between those siblings".to_owned(),
        hint: "Place the page next to another sibling, or at the end of the list.",
    }
}

/// A neighbour that is not a visible sibling there (hidden and unknown ids answer the same).
pub fn not_a_sibling(id: Uuid) -> Error {
    Error::BadRequest {
        code: "docs_not_a_sibling",
        message: format!("{id} is not a sibling there"),
    }
}

/// A position among `at`'s children the caller can view: after `after`, before `before`, else last. When no key
/// fits there the siblings get fresh keys first (keys only), or the slot is refused (409).
pub async fn slot(
    tx: &mut Tx,
    caller: &Caller,
    at: &Placement,
    (after, before): (Option<Uuid>, Option<Uuid>),
    moving: Option<Uuid>,
) -> Result<String> {
    let sib = visible_siblings(tx, caller, at, moving).await?;
    if let Some(key) = key_between(&sib, after, before)? {
        return Ok(key);
    }
    if sibling_count(tx, at, moving).await? > RENUMBER_MAX {
        return Err(no_slot());
    }
    renumber(tx, at, moving).await?;
    let sib = visible_siblings(tx, caller, at, moving).await?;
    key_between(&sib, after, before)?.ok_or_else(no_slot)
}

fn key_between(
    sib: &[(Uuid, String)],
    after: Option<Uuid>,
    before: Option<Uuid>,
) -> Result<Option<String>> {
    let (lo, hi) = neighbours(sib, after, before)?;
    Ok(position::between(lo, hi)
        .ok()
        .filter(|k| k.len() <= MAX_KEY))
}

fn neighbours(
    sib: &[(Uuid, String)],
    after: Option<Uuid>,
    before: Option<Uuid>,
) -> Result<(Option<&str>, Option<&str>)> {
    let find = |id: Uuid| {
        sib.iter()
            .position(|s| s.0 == id)
            .ok_or_else(|| not_a_sibling(id))
    };
    let at = |i: usize| sib.get(i).map(|s| s.1.as_str());
    match (after, before) {
        (Some(a), _) => find(a).map(|i| (at(i), at(i + 1))),
        (None, Some(b)) => find(b).map(|i| (i.checked_sub(1).and_then(at), at(i))),
        (None, None) => Ok((sib.last().map(|s| s.1.as_str()), None)),
    }
}

async fn sibling_count(tx: &mut Tx, at: &Placement, moving: Option<Uuid>) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM omz.docs_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 \
           AND deleted_at IS NULL AND id IS DISTINCT FROM $3",
    )
    .bind(at.space_id)
    .bind(at.parent_id)
    .bind(moving)
    .fetch_one(&mut **tx)
    .await?)
}

/// Fresh short keys for every live sibling under `at` except `moving`, in their order now.
/// Returns how many changed.
pub async fn renumber(tx: &mut Tx, at: &Placement, moving: Option<Uuid>) -> Result<u64> {
    let mut rows: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT position, id FROM omz.docs_pages WHERE space_id = $1 AND parent_id IS NOT DISTINCT FROM $2 \
           AND deleted_at IS NULL AND id IS DISTINCT FROM $3 ORDER BY id FOR NO KEY UPDATE",
    )
    .bind(at.space_id)
    .bind(at.parent_id)
    .bind(moving)
    .fetch_all(&mut **tx)
    .await?;
    rows.sort_unstable();
    let ids: Vec<Uuid> = rows.into_iter().map(|r| r.1).collect();
    let keys = position::many_after(None, None, ids.len())?;
    sqlx::query("SELECT set_config('docs.keys_only', 'on', true)")
        .execute(&mut **tx)
        .await?;
    let done = sqlx::query(
        "UPDATE omz.docs_pages p SET position = n.key FROM unnest($1::uuid[], $2::text[]) AS n(id, key) \
         WHERE p.id = n.id AND p.position IS DISTINCT FROM n.key",
    )
    .bind(&ids)
    .bind(&keys)
    .execute(&mut **tx)
    .await?;
    sqlx::query("SELECT set_config('docs.keys_only', 'off', true)")
        .execute(&mut **tx)
        .await?;
    Ok(done.rows_affected())
}

async fn visible_siblings(
    tx: &mut Tx,
    caller: &Caller,
    at: &Placement,
    moving: Option<Uuid>,
) -> Result<Vec<(Uuid, String)>> {
    Ok(sqlx::query_as(
        "SELECT p.id, p.position FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($4) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($4) sl ON sl.acl_id = s.acl_id \
         WHERE p.space_id = $1 AND p.parent_id IS NOT DISTINCT FROM $2 AND p.deleted_at IS NULL \
           AND p.id IS DISTINCT FROM $3 AND ($5 OR sl.level = 4 OR m.level IS NOT NULL) \
         ORDER BY p.position, p.id",
    )
    .bind(at.space_id)
    .bind(at.parent_id)
    .bind(moving)
    .bind(caller.keys())
    .bind(caller.super_admin())
    .fetch_all(&mut **tx)
    .await?)
}

/// A page's request to move.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsMoveIn)]
pub struct MoveIn {
    /// Destination space (default: the page's).
    pub space_key: Option<String>,
    /// The new parent; null or absent = the top of the space.
    pub parent_id: Option<Uuid>,
    pub after_id: Option<Uuid>,
    pub before_id: Option<Uuid>,
    /// Page admins: take the new place's access even when it is wider (default: former grants are pinned).
    #[serde(default)]
    pub inherit: bool,
}

/// A moved or restored page at its new place, and whether its former grants were pinned on it.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsPlaced)]
pub struct Placed {
    #[serde(flatten)]
    pub page: PageSummary,
    /// True: the new place would have widened access, so the page kept its former grants (now restricted).
    pub access_pinned: bool,
}

fn cycle() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_move_cycle",
        message: "a page cannot move under itself".to_owned(),
        hint: "Pick a parent outside the page's own subtree.",
    }
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/move", operation_id = "docs.page_move", tag = "docs",
    summary = "Move or reorder a page with its subtree",
    description = "Move page id, with every page under it, to a new place: space_key (default its own space), \
parent_id (null = top level), and after_id or before_id among the siblings you can view there (default last). \
Needs edit on the page and on the destination. When the destination would let more people read the page, its \
former grants are pinned on it (access_pinned true, the page becomes restricted); a page admin may send \
inherit: true to take the destination's access instead. Errors: 409 docs_move_cycle (under itself), 422 \
docs_tree_too_deep (more than 100 levels), 409 docs_position_unavailable, 503 docs_tree_busy (retry).",
    params(("id" = Uuid, Path)), request_body = MoveIn, responses((status = 200, body = Placed)))]
async fn page_move(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(b): Json<MoveIn>,
) -> Result<Json<Placed>> {
    caller.write()?;
    let (pinned, from, to) = commit_move(&state, &caller, id, &b).await.map_err(busy)?;
    events::publish_moved(&state, id, from, to).await;
    Ok(Json(Placed {
        page: page_reads::summary(&state, &caller, id).await?,
        access_pinned: pinned,
    }))
}

async fn commit_move(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    b: &MoveIn,
) -> Result<(bool, Uuid, Uuid)> {
    let dest: Option<Uuid> = match b.space_key.as_deref() {
        Some(key) => {
            sqlx::query_scalar("SELECT id FROM omz.docs_spaces WHERE key = $1")
                .bind(key)
                .fetch_optional(state.db()?.pool())
                .await?
        }
        None => None,
    };
    let (mut tx, a) = begin_page(state, caller, id, dest).await?;
    let a = acl::untrashed(a)?;
    a.require(Level::Edit)?;
    let space = acl::space_in(
        &mut tx,
        caller,
        b.space_key.as_deref().unwrap_or(&a.space_key),
    )
    .await?;
    if space.space_id != a.space_id && Some(space.space_id) != dest {
        return Err(tree_busy());
    }
    let at = placement_in(&mut tx, caller, &space, b.parent_id).await?;
    let sub = lock::down(&mut tx, id, Below::All).await?;
    if let Some(parent) = at.parent_id {
        let (contains, depth) = lock::up(&mut tx, parent, Some(id)).await?;
        if contains {
            return Err(cycle());
        }
        lock::fits(Some(depth), sub.height)?;
    }
    let access = plan(&mut tx, caller, &a, &at, &sub.ids, b.inherit).await?;
    let pos = slot(&mut tx, caller, &at, (b.after_id, b.before_id), Some(id)).await?;
    relocate(&mut tx, &a, &at, &pos, &sub.ids).await?;
    apply(&mut tx, caller, id, access).await?;
    let mut data = Map::new();
    data.insert(
        "space_id".to_owned(),
        Value::String(at.space_id.to_string()),
    );
    data.insert("pages".to_owned(), Value::from(sub.ids.len()));
    data.insert("pinned".to_owned(), Value::Bool(access.pinned()));
    db::audit(
        &mut tx,
        caller,
        "docs.page_moved",
        &format!("page:{id}"),
        data,
    )
    .await?;
    tx.commit().await?;
    Ok((access.pinned(), a.space_id, at.space_id))
}

async fn relocate(
    tx: &mut Tx,
    a: &PageAccess,
    at: &Placement,
    pos: &str,
    all: &[Uuid],
) -> Result<()> {
    sqlx::query(
        "UPDATE omz.docs_pages SET parent_id = $2, position = $3, space_id = $4 WHERE id = $1",
    )
    .bind(a.page_id)
    .bind(at.parent_id)
    .bind(pos)
    .bind(at.space_id)
    .execute(&mut **tx)
    .await?;
    if at.space_id != a.space_id {
        bound(tx, BULK_TIMEOUT).await?;
        sqlx::query("UPDATE omz.docs_pages SET space_id = $2 WHERE id = ANY($1)")
            .bind(all)
            .bind(at.space_id)
            .execute(&mut **tx)
            .await?;
        bound(tx, TREE_WRITE_TIMEOUT).await?;
    }
    Ok(())
}

/// What a relocated page's access becomes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Restricted page: its own list travels with it.
    Keep,
    /// Takes this list (the new parent's or the space's).
    Take(Uuid),
    /// Becomes restricted with a copy of this (its former) list.
    Pin(Uuid),
}

impl Access {
    pub fn pinned(self) -> bool {
        matches!(self, Self::Pin(_))
    }
}

/// The lockout refusal: the change would leave the page without you as an admin.
pub fn lockout() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_access_lockout",
        message: "this would take away your own admin access".to_owned(),
        hint: "Keep an admin grant for yourself, or ask a space admin to make the change.",
    }
}

/// Decides the page's access at `to` (under the tree lock) and checks the caller may do it.
#[expect(
    clippy::too_many_arguments,
    reason = "one decision over the page, its place and its subtree"
)]
#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
pub async fn plan(
    tx: &mut Tx,
    caller: &Caller,
    a: &PageAccess,
    to: &Placement,
    subtree: &[Uuid],
    inherit: bool,
) -> Result<Access> {
    let (acl_id, own_acl): (Uuid, bool) = sqlx::query_as(
        "SELECT acl_id, own_acl FROM omz.docs_pages WHERE id = $1 FOR NO KEY UPDATE",
    )
    .bind(a.page_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(page_not_found)?;
    let target = if own_acl { acl_id } else { to.acl_id };
    let (widens, admins) = gained(tx, (acl_id, a.space_id), (target, to.space_id)).await?;
    if admins {
        subtree_admin(tx, caller, subtree, a.space_id).await?;
    }
    let admin = a.level == Level::Admin;
    let access = choose(own_acl, inherit, admin, widens, (acl_id, to.acl_id))?;
    if admin {
        keeps_admin(tx, caller, access, acl_id, to.space_id).await?;
    }
    Ok(access)
}

#[expect(
    clippy::fn_params_excessive_bools,
    reason = "independent switches of one query, named at each call"
)]
fn choose(
    own: bool,
    inherit: bool,
    admin: bool,
    widens: bool,
    (from, to): (Uuid, Uuid),
) -> Result<Access> {
    if inherit && !admin {
        return Err(level_required(Level::Admin));
    }
    if own {
        return Ok(Access::Keep);
    }
    Ok(if widens && !inherit {
        Access::Pin(from)
    } else {
        Access::Take(to)
    })
}

#[derive(FromRow)]
struct Gain {
    acl: bool,
    admins: bool,
}

async fn gained(
    tx: &mut Tx,
    (old, old_space): (Uuid, Uuid),
    (new, new_space): (Uuid, Uuid),
) -> Result<(bool, bool)> {
    let g: Gain = sqlx::query_as(
        "WITH gained AS ( \
           SELECT 'acl' AS via, g.principal, g.level FROM omz.docs_acl_grants g WHERE g.acl_id = $3 \
           UNION ALL \
           SELECT 'admins', g.principal, g.level FROM omz.docs_acl_grants g \
           JOIN omz.docs_spaces s ON s.acl_id = g.acl_id WHERE s.id = $4 AND $4 <> $2 AND g.level = 4) \
         SELECT coalesce(bool_or(n.via = 'acl'), false) AS acl, coalesce(bool_or(n.via = 'admins'), false) AS admins \
         FROM gained n WHERE NOT EXISTS ( \
           SELECT 1 FROM omz.docs_acl_grants h \
           WHERE ((h.acl_id = $1 AND h.level >= n.level) \
                  OR (h.acl_id = (SELECT acl_id FROM omz.docs_spaces WHERE id = $2) AND h.level = 4)) \
             AND (h.principal = n.principal OR h.principal = 'everyone'))",
    )
    .bind(old)
    .bind(old_space)
    .bind(new)
    .bind(new_space)
    .fetch_one(&mut **tx)
    .await?;
    Ok((g.acl, g.admins))
}

async fn subtree_admin(tx: &mut Tx, caller: &Caller, pages: &[Uuid], space: Uuid) -> Result<()> {
    let ok: bool = sqlx::query_scalar(
        "WITH sub AS (SELECT id, acl_id FROM omz.docs_pages WHERE id = ANY($1)) \
         SELECT $3 OR EXISTS (SELECT 1 FROM omz.docs_spaces s JOIN omz.docs_acl_levels($2) l ON l.acl_id = s.acl_id \
                              WHERE s.id = $4 AND l.level = 4) \
                OR NOT EXISTS (SELECT 1 FROM sub LEFT JOIN omz.docs_acl_levels($2) l ON l.acl_id = sub.acl_id \
                               WHERE coalesce(l.level, 0) < 4)",
    )
    .bind(pages)
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(space)
    .fetch_one(&mut **tx)
    .await?;
    if ok {
        Ok(())
    } else {
        Err(level_required(Level::Admin))
    }
}

async fn keeps_admin(
    tx: &mut Tx,
    caller: &Caller,
    access: Access,
    current: Uuid,
    space: Uuid,
) -> Result<()> {
    let list = match access {
        Access::Take(list) => list,
        Access::Keep | Access::Pin(_) => current,
    };
    let ok: bool = sqlx::query_scalar(
        "SELECT $3 OR EXISTS (SELECT 1 FROM omz.docs_acl_levels($2) l WHERE l.acl_id = $1 AND l.level = 4) \
                OR EXISTS (SELECT 1 FROM omz.docs_spaces s JOIN omz.docs_acl_levels($2) l ON l.acl_id = s.acl_id \
                           WHERE s.id = $4 AND l.level = 4)",
    )
    .bind(list)
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(space)
    .fetch_one(&mut **tx)
    .await?;
    if ok { Ok(()) } else { Err(lockout()) }
}

/// Applies `access` to the page and every descendant that inherits from it.
pub async fn apply(tx: &mut Tx, caller: &Caller, page: Uuid, access: Access) -> Result<()> {
    match access {
        Access::Keep => {}
        Access::Take(list) => {
            lock::inherit(tx, page, list).await?;
        }
        Access::Pin(from) => {
            let list: Uuid =
                sqlx::query_scalar("INSERT INTO omz.docs_acls DEFAULT VALUES RETURNING id")
                    .fetch_one(&mut **tx)
                    .await?;
            sqlx::query(
                "INSERT INTO omz.docs_acl_grants (acl_id, principal, level, label, granted_by) \
                 SELECT $1, g.principal, g.level, g.label, $3 FROM omz.docs_acl_grants g WHERE g.acl_id = $2",
            )
            .bind(list)
            .bind(from)
            .bind(caller.person_id())
            .execute(&mut **tx)
            .await?;
            sqlx::query("UPDATE omz.docs_pages SET own_acl = true WHERE id = $1")
                .bind(page)
                .execute(&mut **tx)
                .await?;
            lock::inherit(tx, page, list).await?;
        }
    }
    Ok(())
}

#[derive(OpenApi)]
#[openapi(paths(page_move), components(schemas(MoveIn, Placed)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/move", post(page_move))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Access, choose, key_between, neighbours};

    fn sib() -> Vec<(Uuid, String)> {
        vec![
            (Uuid::from_u128(1), "a0".to_owned()),
            (Uuid::from_u128(2), "a1".to_owned()),
            (Uuid::from_u128(3), "a2".to_owned()),
        ]
    }

    #[test]
    fn neighbours_are_read_from_the_visible_siblings() {
        let s = sib();
        let one = Some(Uuid::from_u128(1));
        let three = Some(Uuid::from_u128(3));
        assert_eq!(neighbours(&s, one, None).unwrap(), (Some("a0"), Some("a1")));
        assert_eq!(neighbours(&s, three, None).unwrap(), (Some("a2"), None));
        assert_eq!(neighbours(&s, None, one).unwrap(), (None, Some("a0")));
        assert_eq!(
            neighbours(&s, None, three).unwrap(),
            (Some("a1"), Some("a2"))
        );
        assert_eq!(neighbours(&s, None, None).unwrap(), (Some("a2"), None));
        assert_eq!(neighbours(&[], None, None).unwrap(), (None, None));
        assert!(neighbours(&s, Some(Uuid::nil()), None).is_err());
        assert!(neighbours(&s, None, Some(Uuid::nil())).is_err());
        assert_eq!(key_between(&s, one, None).unwrap().as_deref(), Some("a0V"));
        assert_eq!(key_between(&[], None, None).unwrap().as_deref(), Some("a0"));
        let tied = vec![
            (Uuid::from_u128(1), "a0".to_owned()),
            (Uuid::from_u128(2), "a0".to_owned()),
        ];
        assert_eq!(
            key_between(&tied, Some(Uuid::from_u128(1)), None).unwrap(),
            None
        );
        let long = vec![(Uuid::from_u128(1), format!("a0{}1", "0".repeat(126)))];
        assert_eq!(
            key_between(&long, None, Some(Uuid::from_u128(1)))
                .unwrap()
                .as_deref(),
            Some("a0")
        );
    }

    #[test]
    fn access_follows_the_place_unless_it_widens() {
        let (from, to) = (Uuid::from_u128(1), Uuid::from_u128(2));
        assert_eq!(
            choose(true, false, false, true, (from, to)).unwrap(),
            Access::Keep
        );
        assert_eq!(
            choose(false, false, false, true, (from, to)).unwrap(),
            Access::Pin(from)
        );
        assert_eq!(
            choose(false, false, false, false, (from, to)).unwrap(),
            Access::Take(to)
        );
        assert_eq!(
            choose(false, true, true, true, (from, to)).unwrap(),
            Access::Take(to)
        );
        assert!(choose(false, true, false, false, (from, to)).is_err());
        assert!(Access::Pin(from).pinned());
        assert!(!Access::Take(to).pinned());
        assert!(!Access::Keep.pinned());
    }
}
