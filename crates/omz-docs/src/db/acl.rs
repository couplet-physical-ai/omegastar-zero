//! A caller's level on one page or space, from the access lists and the `omz_docmodel::access` rules.
//! Also the `ETag` helpers.
//! A page the caller cannot view answers 404 like a missing one.
//! So does anything in another person's personal space or a hidden space.

use axum::http::{HeaderMap, HeaderValue, header};
use omz_core::{AppState, Result};
use omz_docmodel::access::{self as rules, Override};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use sqlx::{FromRow, PgConnection, PgExecutor};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, Tx};
use crate::error::{archived, level_required, page_not_found, space_not_found};

/// A page and the caller's effective level on it.
#[derive(Clone, Debug, PartialEq, Eq)]
#[expect(
    clippy::struct_excessive_bools,
    reason = "independent facts of one page row, read together"
)]
pub struct PageAccess {
    pub page_id: Uuid,
    pub space_id: Uuid,
    pub space_key: String,
    pub parent_id: Option<Uuid>,
    pub acl_id: Uuid,
    pub own_acl: bool,
    pub trashed: bool,
    pub archived: bool,
    pub level: Level,
    /// The level came only from the server admin override.
    pub break_glass: bool,
    /// A space admin or server admin: sees and administers every page of the space.
    pub sees_all: bool,
}

impl PageAccess {
    /// 403 `docs_level_required` unless the level reaches `needed`; in an archived space only admins change things.
    pub fn require(&self, needed: Level) -> Result<&Self> {
        require(self.level, needed)?;
        if self.archived {
            in_archive(self.level, needed)?;
        }
        Ok(self)
    }
}

/// A space and the caller's space-wide level (`None`: it sees only some of its pages).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceAccess {
    pub space_id: Uuid,
    pub key: String,
    pub acl_id: Uuid,
    pub kind: String,
    pub archived: bool,
    pub level: Option<Level>,
    /// A space admin or server admin: sees every page of the space.
    pub sees_all: bool,
}

impl SpaceAccess {
    /// [`PageAccess::require`] on the space's own access list.
    pub fn require(&self, needed: Level) -> Result<&Self> {
        let level = self.level.ok_or_else(|| level_required(needed))?;
        require(level, needed)?;
        if self.archived {
            in_archive(level, needed)?;
        }
        Ok(self)
    }
}

fn require(level: Level, needed: Level) -> Result<()> {
    if level < needed {
        return Err(level_required(needed));
    }
    Ok(())
}

// In an archived space only admins change anything.
fn in_archive(level: Level, needed: Level) -> Result<()> {
    if needed > Level::View && level < Level::Admin {
        return Err(archived());
    }
    Ok(())
}

/// The effective level from what the caller's keys reach in the governing list and in the space list.
/// The flag is set when only the server admin override gave it.
pub fn effective(caller: &Caller, acl_level: i16, space_level: i16) -> (Option<Level>, bool) {
    let acl_level =
        u8::try_from(acl_level.clamp(0, i16::from(rules::ADMIN))).unwrap_or(rules::NONE);
    let plain_by = if space_level == i16::from(rules::ADMIN) {
        Override::SpaceAdmin
    } else {
        Override::None
    };
    let by = if caller.super_admin() {
        Override::SuperAdmin
    } else {
        plain_by
    };
    let plain = rules::effective(acl_level, plain_by);
    let level = rules::effective(acl_level, by);
    (
        Level::from_rank(i16::from(level)),
        plain == rules::NONE && level != rules::NONE,
    )
}

#[derive(FromRow)]
struct PageRow {
    id: Uuid,
    space_id: Uuid,
    space_key: String,
    parent_id: Option<Uuid>,
    acl_id: Uuid,
    own_acl: bool,
    trashed: bool,
    archived: bool,
    acl_level: i16,
    space_level: i16,
}

async fn page_row(conn: impl PgExecutor<'_>, caller: &Caller, id: Uuid) -> Result<Option<PageRow>> {
    Ok(sqlx::query_as(
        "SELECT p.id, p.space_id, s.key AS space_key, p.parent_id, p.acl_id, p.own_acl, \
                p.deleted_at IS NOT NULL AS trashed, s.archived_at IS NOT NULL AS archived, \
                coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = p.acl_id), 0)::int2 \
                  AS acl_level, \
                coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 \
                  AS space_level \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         WHERE p.id = $1 AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3)",
    )
    .bind(id)
    .bind(caller.keys())
    .bind(caller.person_id())
    .fetch_optional(conn)
    .await?)
}

fn page_access(caller: &Caller, row: Option<PageRow>) -> Result<PageAccess> {
    let row = row.ok_or_else(page_not_found)?;
    let (level, break_glass) = effective(caller, row.acl_level, row.space_level);
    let level = level.ok_or_else(page_not_found)?;
    Ok(PageAccess {
        page_id: row.id,
        space_id: row.space_id,
        space_key: row.space_key,
        parent_id: row.parent_id,
        acl_id: row.acl_id,
        own_acl: row.own_acl,
        trashed: row.trashed,
        archived: row.archived,
        level,
        break_glass,
        sees_all: caller.super_admin() || row.space_level == i16::from(rules::ADMIN),
    })
}

/// The caller's access to a page that is not in the trash; hidden, trashed and unknown pages are all 404.
pub async fn page(state: &AppState, caller: &Caller, id: Uuid) -> Result<PageAccess> {
    untrashed(page_any(state, caller, id).await?)
}

/// [`page`], trashed pages included (restore, delete forever, the trash list).
pub async fn page_any(state: &AppState, caller: &Caller, id: Uuid) -> Result<PageAccess> {
    page_access(caller, page_row(state.db()?.pool(), caller, id).await?)
}

/// [`page`] read on `conn` (a [`db::snapshot`]): a plain read, nothing locked.
pub async fn page_on(conn: &mut PgConnection, caller: &Caller, id: Uuid) -> Result<PageAccess> {
    untrashed(page_access(caller, page_row(conn, caller, id).await?)?)
}

/// [`page_any`] decided inside `tx`: the page row and then its access lists are held FOR SHARE, so the level holds
/// until commit (an access change waits for this transaction).
pub async fn page_any_in(tx: &mut Tx, caller: &Caller, id: Uuid) -> Result<PageAccess> {
    held_page(tx, caller, id, Hold::Share).await
}

/// [`page`] decided inside `tx` (see [`page_any_in`]).
pub async fn page_in(tx: &mut Tx, caller: &Caller, id: Uuid) -> Result<PageAccess> {
    untrashed(page_any_in(tx, caller, id).await?)
}

/// [`page_in`] for a writer that then updates the page row.
/// The row is held FOR NO KEY UPDATE and its access lists FOR SHARE.
/// Two FOR SHARE holders upgrading the same row would deadlock.
pub async fn page_for_update_in(tx: &mut Tx, caller: &Caller, id: Uuid) -> Result<PageAccess> {
    untrashed(held_page(tx, caller, id, Hold::Update).await?)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Hold {
    Share,
    Update,
}

async fn held_page(tx: &mut Tx, caller: &Caller, id: Uuid, how: Hold) -> Result<PageAccess> {
    let sql = match how {
        Hold::Share => {
            "SELECT p.acl_id, s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
             WHERE p.id = $1 FOR SHARE OF p"
        }
        Hold::Update => {
            "SELECT p.acl_id, s.acl_id FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
             WHERE p.id = $1 FOR NO KEY UPDATE OF p"
        }
    };
    let (page_acl, space_acl): (Uuid, Uuid) = sqlx::query_as(sql)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(page_not_found)?;
    hold_acls(tx, &[page_acl, space_acl]).await?;
    page_access(caller, page_row(&mut **tx, caller, id).await?)
}

/// Holds access lists FOR SHARE, in ascending id order. Lock order: tree locks, then page rows, then space rows,
/// then access lists; audit rows come last.
pub async fn hold_acls(tx: &mut Tx, acls: &[Uuid]) -> Result<()> {
    let mut ids = acls.to_vec();
    ids.sort_unstable();
    ids.dedup();
    sqlx::query("SELECT id FROM omz.docs_acls WHERE id = ANY($1) ORDER BY id FOR SHARE")
        .bind(&ids)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// An access change holds the list it rewrites FOR UPDATE.
/// It waits for every writer holding it FOR SHARE, and every later writer decides on the new grants.
pub async fn hold_for_change(tx: &mut Tx, acl: Uuid) -> Result<()> {
    sqlx::query("SELECT id FROM omz.docs_acls WHERE id = $1 FOR UPDATE")
        .bind(acl)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// A trashed page answers like a missing one.
pub fn untrashed(access: PageAccess) -> Result<PageAccess> {
    if access.trashed {
        return Err(page_not_found());
    }
    Ok(access)
}

/// A server admin's read of a page no grant of theirs reaches: one `docs.break_glass` audit row per read.
pub async fn audit_break_glass(
    state: &AppState,
    caller: &Caller,
    access: &PageAccess,
) -> Result<()> {
    if !access.break_glass {
        return Ok(());
    }
    let mut tx = db::begin(state).await?;
    let mut data = Map::new();
    data.insert(
        "space_id".to_owned(),
        Value::String(access.space_id.to_string()),
    );
    let target = format!("page:{}", access.page_id);
    db::audit(&mut tx, caller, "docs.break_glass", &target, data).await?;
    tx.commit().await?;
    Ok(())
}

#[derive(FromRow)]
struct SpaceRow {
    id: Uuid,
    key: String,
    acl_id: Uuid,
    kind: String,
    archived: bool,
    space_level: i16,
    any_page: bool,
}

/// The caller's access to a space: a space-wide grant, or at least one page it can view; else 404.
pub async fn space(state: &AppState, caller: &Caller, key: &str) -> Result<SpaceAccess> {
    let row = space_row(state.db()?.pool(), caller, key).await?;
    space_access(caller, row.ok_or_else(space_not_found)?).ok_or_else(space_not_found)
}

/// [`space`] decided inside `tx`: the space's access list is held FOR SHARE before the read.
pub async fn space_in(tx: &mut Tx, caller: &Caller, key: &str) -> Result<SpaceAccess> {
    let acl: Uuid = sqlx::query_scalar(
        "SELECT acl_id FROM omz.docs_spaces WHERE key = omz.docs_space_key($1) AND deleted_at IS NULL",
    )
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(space_not_found)?;
    hold_acls(tx, &[acl]).await?;
    let row = space_row(&mut **tx, caller, key).await?;
    space_access(caller, row.ok_or_else(space_not_found)?).ok_or_else(space_not_found)
}

async fn space_row(
    conn: impl PgExecutor<'_>,
    caller: &Caller,
    key: &str,
) -> Result<Option<SpaceRow>> {
    Ok(sqlx::query_as(
        "SELECT s.id, s.key, s.acl_id, s.kind, s.archived_at IS NOT NULL AS archived, \
                coalesce((SELECT l.level FROM omz.docs_acl_levels($2) l WHERE l.acl_id = s.acl_id), 0)::int2 \
                  AS space_level, \
                EXISTS (SELECT 1 FROM omz.docs_pages p JOIN omz.docs_acl_levels($2) l ON l.acl_id = p.acl_id \
                        WHERE p.space_id = s.id AND p.deleted_at IS NULL) AS any_page \
         FROM omz.docs_spaces s WHERE s.key = omz.docs_space_key($1) AND s.deleted_at IS NULL \
           AND (s.shared OR s.owner_id = $3)",
    )
    .bind(key)
    .bind(caller.keys())
    .bind(caller.person_id())
    .fetch_optional(conn)
    .await?)
}

fn space_access(caller: &Caller, row: SpaceRow) -> Option<SpaceAccess> {
    let (level, _) = effective(caller, row.space_level, row.space_level);
    if level.is_none() && !row.any_page {
        return None;
    }
    Some(SpaceAccess {
        space_id: row.id,
        key: row.key,
        acl_id: row.acl_id,
        kind: row.kind,
        archived: row.archived,
        level,
        sees_all: caller.super_admin() || row.space_level == i16::from(rules::ADMIN),
    })
}

/// A strong `ETag` over `parts`: the hex of the first 16 bytes of their length-prefixed SHA-256.
pub fn etag(parts: &[&[u8]]) -> String {
    let mut hasher = Sha256::new();
    for part in parts {
        hasher.update(u64::try_from(part.len()).unwrap_or(u64::MAX).to_le_bytes());
        hasher.update(part);
    }
    let digest: [u8; 32] = hasher.finalize().into();
    let head: &[u8; 16] = digest.first_chunk().unwrap_or(&[0; 16]);
    format!("\"{}\"", hex::encode(head))
}

/// The caller's principal keys as `ETag` input, so a change of principals changes every tag.
pub fn keys_tag(caller: &Caller) -> Vec<u8> {
    let mut out = caller.keys().join("\n").into_bytes();
    out.push(u8::from(caller.super_admin()));
    out
}

/// `If-None-Match` names `tag` (weak or strong) or is `*`.
pub fn not_modified(headers: &HeaderMap, tag: &str) -> bool {
    let Some(value) = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    value
        .split(',')
        .map(str::trim)
        .any(|candidate| candidate == "*" || candidate.trim_start_matches("W/") == tag)
}

/// `ETag` and `Cache-Control: private, no-cache`.
pub fn cache_headers(tag: &str) -> [(header::HeaderName, HeaderValue); 2] {
    let tag = HeaderValue::from_str(tag).unwrap_or(HeaderValue::from_static("\"0\""));
    [
        (header::ETAG, tag),
        (
            header::CACHE_CONTROL,
            HeaderValue::from_static("private, no-cache"),
        ),
    ]
}

#[cfg(test)]
mod tests {
    use axum::http::{HeaderMap, HeaderValue, header};
    use uuid::Uuid;

    use super::{PageAccess, SpaceAccess, cache_headers, etag, not_modified};
    use crate::caller::Level;

    fn page(level: Level) -> PageAccess {
        PageAccess {
            page_id: Uuid::nil(),
            space_id: Uuid::nil(),
            space_key: "ENG".to_owned(),
            parent_id: None,
            acl_id: Uuid::nil(),
            own_acl: false,
            trashed: false,
            archived: false,
            level,
            break_glass: false,
            sees_all: false,
        }
    }

    fn space(level: Option<Level>) -> SpaceAccess {
        SpaceAccess {
            space_id: Uuid::nil(),
            key: "ENG".to_owned(),
            acl_id: Uuid::nil(),
            kind: "team".to_owned(),
            archived: false,
            level,
            sees_all: false,
        }
    }

    fn code(result: Result<(), omz_core::Error>) -> String {
        result.map_or_else(|error| error.body().error.code, |()| "ok".to_owned())
    }

    #[test]
    fn a_level_allows_what_it_reaches_and_an_archive_only_reading_or_admins() {
        let cases = [
            (Level::View, false, Level::View, "ok"),
            (Level::View, false, Level::Comment, "docs_level_required"),
            (Level::Comment, false, Level::Comment, "ok"),
            (Level::Edit, false, Level::Admin, "docs_level_required"),
            (Level::Admin, false, Level::Admin, "ok"),
            (Level::View, true, Level::View, "ok"),
            (Level::Edit, true, Level::View, "ok"),
            (Level::Edit, true, Level::Comment, "docs_archived"),
            (Level::Edit, true, Level::Edit, "docs_archived"),
            (Level::Comment, true, Level::Edit, "docs_level_required"),
            (Level::Admin, true, Level::Edit, "ok"),
            (Level::Admin, true, Level::Admin, "ok"),
        ];
        for (level, archived, needed, want) in cases {
            let on_page = PageAccess {
                archived,
                ..page(level)
            };
            let on_space = SpaceAccess {
                archived,
                ..space(Some(level))
            };
            let on_page = code(on_page.require(needed).map(|_| ()));
            let on_space = code(on_space.require(needed).map(|_| ()));
            assert_eq!(
                [on_page, on_space],
                [want; 2],
                "{level:?} archived={archived} needs {needed:?}"
            );
        }
        assert_eq!(
            code(space(None).require(Level::View).map(|_| ())),
            "docs_level_required"
        );
    }

    #[test]
    fn etags_hash_every_part_with_its_length() {
        let tag = etag(&[b"ab", b"c"]);
        assert_eq!(tag.len(), 34);
        assert!(tag.starts_with('"') && tag.ends_with('"'));
        assert!(tag.trim_matches('"').bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(tag, etag(&[b"ab", b"c"]));
        assert_ne!(tag, etag(&[b"a", b"bc"]));
        assert_ne!(tag, etag(&[b"abc"]));
        assert_eq!(etag(&[]), "\"e3b0c44298fc1c149afbf4c8996fb924\"");
    }

    #[test]
    fn if_none_match_names_the_tag_weakly_strongly_or_with_a_star() {
        let tag = "\"abc\"";
        let cases: [(Option<&str>, bool); 7] = [
            (None, false),
            (Some("\"abc\""), true),
            (Some("W/\"abc\""), true),
            (Some("\"x\", \"abc\""), true),
            (Some("*"), true),
            (Some("\"abd\""), false),
            (Some(""), false),
        ];
        for (header_value, want) in cases {
            let mut headers = HeaderMap::new();
            if let Some(value) = header_value {
                headers.insert(header::IF_NONE_MATCH, HeaderValue::from_str(value).unwrap());
            }
            assert_eq!(not_modified(&headers, tag), want, "{header_value:?}");
        }
        let mut opaque = HeaderMap::new();
        opaque.insert(
            header::IF_NONE_MATCH,
            HeaderValue::from_bytes(b"\"abc\"\xff").unwrap(),
        );
        assert!(!not_modified(&opaque, tag));
    }

    #[test]
    fn cache_headers_carry_the_tag_and_ask_for_revalidation() {
        let [(etag_name, etag_value), (cache_name, cache_value)] = cache_headers("\"abc\"");
        assert_eq!(
            (etag_name, etag_value),
            (header::ETAG, HeaderValue::from_static("\"abc\""))
        );
        assert_eq!(
            (cache_name, cache_value),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-cache")
            )
        );
        let [(_, fallback), _] = cache_headers("bad\ntag");
        assert_eq!(fallback, "\"0\"");
    }
}
