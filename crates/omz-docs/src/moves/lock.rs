//! One lock per space, taken first by every write that changes the tree (create under a parent, move, trash,
//! restore, delete forever, copy); content writes never take it. Also the bounded tree walks those writes use.

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use uuid::Uuid;

use crate::caller::Caller;
use crate::db::acl::{self, PageAccess, SpaceAccess};
use crate::db::{self, Tx};
use crate::error::{page_not_found, space_not_found};
use crate::limits::MAX_DEPTH;

/// Tries to lock a page's space before giving up (each retry means the page changed space meanwhile).
const TRIES: usize = 3;
/// Advisory-lock namespace of the docs tree locks (first key of `pg_advisory_xact_lock(int4, int4)`).
const NAMESPACE: i32 = 0x0D0C_7EE0;
/// Bound on every statement of a tree write, the lock wait included.
pub const TREE_WRITE_TIMEOUT: &str = "5s";
/// Bound on one statement that writes a whole subtree.
pub const BULK_TIMEOUT: &str = "60s";
/// SQLSTATEs that mean "another tree write holds the lock": `query_canceled`, deadlock, lock timeout.
const BUSY_STATES: [&str; 3] = ["57014", "40P01", "55P03"];

/// Takes the tree locks of `spaces` (each once, in key order) until `tx` ends and bounds its statements.
pub async fn lock_spaces(tx: &mut Tx, spaces: &[Uuid]) -> Result<()> {
    bound(tx, TREE_WRITE_TIMEOUT).await?;
    sqlx::query("SELECT set_config('lock_timeout', $1, true)")
        .bind(TREE_WRITE_TIMEOUT)
        .execute(&mut **tx)
        .await?;
    for k in key_set(spaces) {
        sqlx::query("SELECT pg_advisory_xact_lock($1, $2)")
            .bind(NAMESPACE)
            .bind(k)
            .execute(&mut **tx)
            .await
            .map_err(|e| busy(e.into()))?;
    }
    Ok(())
}

/// Bounds the statements that follow in `tx`.
pub async fn bound(tx: &mut Tx, timeout: &str) -> Result<()> {
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(timeout)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// A statement cancelled by the bound, a deadlock victim or a lock timeout is the retryable `503 docs_tree_busy`.
pub fn busy(e: Error) -> Error {
    let busy_state = matches!(&e, Error::Db(sqlx::Error::Database(d))
        if d.code().is_some_and(|c| BUSY_STATES.contains(&c.as_ref())));
    if busy_state { tree_busy() } else { e }
}

/// `503 docs_tree_busy`: another tree write got in the way.
pub fn tree_busy() -> Error {
    Error::Domain {
        status: StatusCode::SERVICE_UNAVAILABLE,
        code: "docs_tree_busy",
        message: "another change to this space's page tree is in progress".to_owned(),
        hint: "Retry in a second: tree changes in one space run one at a time.",
    }
}

/// `422 docs_tree_too_deep`: the change would nest a page deeper than [`MAX_DEPTH`] levels.
pub fn too_deep() -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_tree_too_deep",
        message: format!("pages nest at most {MAX_DEPTH} levels deep"),
        hint: "Pick a parent higher up the tree.",
    }
}

/// A transaction holding the tree locks of page `id`'s space and of `other`.
/// The caller's access to the page, trashed or not, is read under them.
/// Hidden and unknown pages are the same 404.
pub async fn begin_page(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    other: Option<Uuid>,
) -> Result<(Tx, PageAccess)> {
    let mut seen: Vec<Uuid> = other.into_iter().collect();
    for _ in 0..TRIES {
        let mut tx = db::begin(state).await?;
        let space: Uuid = sqlx::query_scalar("SELECT space_id FROM omz.docs_pages WHERE id = $1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(page_not_found)?;
        seen.push(space);
        lock_spaces(&mut tx, &seen).await?;
        let access = acl::page_any_in(&mut tx, caller, id).await.map_err(busy)?;
        if seen.contains(&access.space_id) {
            return Ok((tx, access));
        }
    }
    Err(tree_busy())
}

/// A transaction holding the tree locks of space `key` and of `other`.
/// The caller's access is read under them.
pub async fn begin_space(
    state: &AppState,
    caller: &Caller,
    key: &str,
    other: Option<Uuid>,
) -> Result<(Tx, SpaceAccess)> {
    for _ in 0..TRIES {
        let mut tx = db::begin(state).await?;
        let space: Uuid = sqlx::query_scalar(
            "SELECT id FROM omz.docs_spaces WHERE key = omz.docs_space_key($1) AND deleted_at IS NULL",
        )
        .bind(key)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(space_not_found)?;
        lock_spaces(
            &mut tx,
            &[space].into_iter().chain(other).collect::<Vec<_>>(),
        )
        .await?;
        let access = acl::space_in(&mut tx, caller, key).await.map_err(busy)?;
        if access.space_id == space {
            return Ok((tx, access));
        }
    }
    Err(tree_busy())
}

pub(crate) fn key_set(spaces: &[Uuid]) -> Vec<i32> {
    let mut keys: Vec<i32> = spaces.iter().copied().map(key).collect();
    keys.sort_unstable();
    keys.dedup();
    keys
}

fn key(space: Uuid) -> i32 {
    let b = space.as_u128();
    let folded = (b ^ (b >> 32) ^ (b >> 64) ^ (b >> 96)) & 0xFFFF_FFFF;
    i32::from_ne_bytes(u32::try_from(folded).unwrap_or(0).to_ne_bytes())
}

/// Which children a downward walk enters (the start page is always included).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Below {
    /// Every page, trashed or not.
    All,
    /// Pages not in the trash.
    Live,
    /// Pages that are not restricted themselves (access inheritance).
    Inheriting,
}

/// A subtree: its page ids (start first) and how many levels it spans below the start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Walk {
    pub ids: Vec<Uuid>,
    pub height: i32,
}

/// The pages under `page` (itself first) the walk `below` enters.
pub async fn down(tx: &mut Tx, page: Uuid, below: Below) -> Result<Walk> {
    let rows: Vec<(Uuid, i32)> = sqlx::query_as(
        "WITH RECURSIVE sub AS ( \
           SELECT id, 0 AS depth FROM omz.docs_pages WHERE id = $1 \
           UNION ALL \
           SELECT c.id, sub.depth + 1 FROM omz.docs_pages c JOIN sub ON c.parent_id = sub.id \
           WHERE sub.depth < $2 AND (NOT $3 OR c.deleted_at IS NULL) AND (NOT $4 OR NOT c.own_acl)) \
         SELECT id, depth FROM sub ORDER BY depth, id",
    )
    .bind(page)
    .bind(MAX_DEPTH)
    .bind(below == Below::Live)
    .bind(below == Below::Inheriting)
    .fetch_all(&mut **tx)
    .await?;
    walked(rows)
}

fn walked(rows: Vec<(Uuid, i32)>) -> Result<Walk> {
    let height = rows.iter().map(|r| r.1).max().unwrap_or(0);
    if height >= MAX_DEPTH {
        return Err(too_deep());
    }
    Ok(Walk {
        ids: rows.into_iter().map(|r| r.0).collect(),
        height,
    })
}

/// Where `parent` sits: whether `page` is `parent` or one of its ancestors, and how many ancestors `parent` has.
pub async fn up(tx: &mut Tx, parent: Uuid, page: Option<Uuid>) -> Result<(bool, i32)> {
    Ok(sqlx::query_as(
        "WITH RECURSIVE up AS ( \
           SELECT id, parent_id, 0 AS depth FROM omz.docs_pages WHERE id = $1 \
           UNION ALL \
           SELECT p.id, p.parent_id, up.depth + 1 FROM omz.docs_pages p JOIN up ON p.id = up.parent_id \
           WHERE up.depth < $2) \
         SELECT coalesce(bool_or(id = $3), false), coalesce(max(depth), 0) FROM up",
    )
    .bind(parent)
    .bind(MAX_DEPTH)
    .bind(page)
    .fetch_one(&mut **tx)
    .await?)
}

/// Refuses a page `height` levels tall placed under a parent with `parent_depth` ancestors (None = top level).
pub fn fits(parent_depth: Option<i32>, height: i32) -> Result<()> {
    let depth = parent_depth.map_or(0, |d| d.saturating_add(1));
    if depth.saturating_add(height) >= MAX_DEPTH {
        return Err(too_deep());
    }
    Ok(())
}

/// Refuses a subtree `height` levels tall placed under `parent` when it would nest too deep.
pub async fn fits_under(tx: &mut Tx, parent: Option<Uuid>, height: i32) -> Result<()> {
    let Some(parent) = parent else {
        return fits(None, height);
    };
    fits(Some(up(tx, parent, None).await?.1), height)
}

/// Sets `acl` on `page` and every descendant that is not itself restricted; returns the pages walked.
pub async fn inherit(tx: &mut Tx, page: Uuid, acl: Uuid) -> Result<Vec<Uuid>> {
    let walk = down(tx, page, Below::Inheriting).await?;
    bound(tx, BULK_TIMEOUT).await?;
    sqlx::query(
        "UPDATE omz.docs_pages SET acl_id = $2 WHERE id = ANY($1) AND acl_id IS DISTINCT FROM $2",
    )
    .bind(&walk.ids)
    .bind(acl)
    .execute(&mut **tx)
    .await?;
    bound(tx, TREE_WRITE_TIMEOUT).await?;
    Ok(walk.ids)
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;
    use uuid::Uuid;

    use super::{fits, key, key_set, too_deep, tree_busy, walked};

    #[test]
    fn locks_go_in_key_order_once_each() {
        let (a, b) = (Uuid::from_u128(1 << 70 | 5), Uuid::from_u128(9));
        let ks = key_set(&[a, b]);
        assert!(ks.is_sorted());
        assert_eq!(key_set(&[b, a]), ks);
        assert_eq!(key_set(&[a, a]), vec![key(a)]);
        assert_eq!(key(Uuid::from_u128(3)), 3);
        assert_eq!(key(Uuid::from_u128(3 << 32 | 1)), 2);
        assert_eq!(key(Uuid::from_u128(1 << 64 | 1 << 96)), 0);
        assert_eq!(key(Uuid::from_u128(0xFFFF_FFFF)), -1);
        assert_eq!(key(Uuid::from_u128(2 << 96 | 1 << 32 | 7)), 4);
    }

    #[test]
    fn depth_is_refused_at_the_bound_not_before() {
        assert!(fits(None, 99).is_ok());
        assert!(fits(None, 100).is_err());
        assert!(fits(Some(97), 1).is_ok());
        assert!(fits(Some(98), 1).is_err());
        assert!(fits(Some(0), 98).is_ok());
        assert!(fits(Some(i32::MAX), 0).is_err());
    }

    #[test]
    fn a_walk_that_reaches_the_bound_is_an_error() {
        let ok = walked(vec![(Uuid::nil(), 0), (Uuid::max(), 99)]).unwrap();
        assert_eq!((ok.ids.len(), ok.height), (2, 99));
        assert!(walked(vec![(Uuid::nil(), 100)]).is_err());
        assert_eq!(walked(Vec::new()).unwrap().height, 0);
    }

    #[test]
    fn refusals_carry_their_codes() {
        assert_eq!(tree_busy().status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(too_deep().body().error.code, "docs_tree_too_deep");
    }
}
