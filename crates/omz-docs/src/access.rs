//! Sharing: a space's access list (what every unrestricted page inherits) and a page's restriction (its own list,
//! inherited by its unrestricted descendants), read and replaced. Sockets whose level changed are re-checked.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::PgConnection;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::acl::{self, PageAccess, SpaceAccess};
use crate::db::grants::{self, Grant, GrantIn};
use crate::db::{self, Tx};
use crate::events::{DocsEvent, publish};
use crate::me::SpaceRef;
use crate::moves::lock::{begin_page, begin_space, busy, inherit};
use crate::page_reads::{self, PageRef};
use crate::spaces::admin_of;
use crate::{live, share};

/// Who can open a space.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsSpaceAccess)]
pub struct SpaceAccessOut {
    pub grants: Vec<Grant>,
    /// Your space-wide level; null when you see the space only through pages shared with you.
    pub my_level: Option<Level>,
    pub can_manage: bool,
    /// Changes whenever the grants change; send it back as `if_match` or If-Match.
    pub etag: String,
    /// Only on a change, only when true: live edits accepted before it were not stored within 5 s.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stored_pending: bool,
}

/// A space's whole new access list.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsSpaceAccessIn)]
pub struct SpaceAccessIn {
    /// Replaces the whole list.
    pub grants: Vec<GrantIn>,
    /// Server admins: allow leaving yourself out.
    pub force: Option<bool>,
    /// The `etag` you read; 409 `docs_access_stale` if the grants changed since (wins over If-Match).
    pub if_match: Option<String>,
}

/// Where a page's access comes from.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsAccessSource)]
pub struct Inherits {
    /// space | page
    pub kind: String,
    /// The restricted page whose list applies; null for kind space or when that page is hidden from you.
    pub page: Option<PageRef>,
    pub space: SpaceRef,
}

/// Who can open a page.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsPageAccess)]
pub struct PageAccessOut {
    pub restricted: bool,
    pub inherits_from: Inherits,
    /// The list in effect, its own or inherited.
    pub grants: Vec<Grant>,
    /// They always have admin.
    pub space_admins: Vec<Grant>,
    pub my_level: Level,
    pub can_manage: bool,
    /// Changes whenever the grants, the restriction or the space admins change; send it back as `if_match`.
    pub etag: String,
    /// Only on a change, only when true: live edits accepted before it were not stored within 5 s.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub stored_pending: bool,
}

/// A page's new access.
#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsPageAccessIn)]
pub struct PageAccessIn {
    /// true: the page gets its own list (`grants`); false: it inherits again.
    pub restricted: bool,
    pub grants: Option<Vec<GrantIn>>,
    /// Accepted for the space form's sake; on a page, space and server admins always keep admin.
    #[serde(rename = "force")]
    _force: Option<bool>,
    /// The `etag` you read; 409 `docs_access_stale` if access changed since (wins over If-Match).
    pub if_match: Option<String>,
}

/// `409 docs_acl_lockout`: the change would take away the caller's own admin.
pub fn lockout() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_acl_lockout",
        message: "this change would remove your own admin access".to_owned(),
        hint: "Keep an admin grant that covers you (GET /api/v1/docs/me lists your principals), or ask a space \
               admin to make the change.",
    }
}

/// `409 docs_acl_no_admin`: a space's list needs an admin grant.
pub fn no_admin() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_acl_no_admin",
        message: "a space needs at least one admin grant".to_owned(),
        hint: "Keep at least one principal at level admin.",
    }
}

/// `409 docs_access_stale`: access changed since the caller read it.
pub fn access_stale() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_access_stale",
        message: "access changed since you read it".to_owned(),
        hint: "Read the access again (GET …/access returns its etag), then retry with that etag as if_match.",
    }
}

/// Refuses unless `if_match` (when sent) names `etag`; quotes and a weak `W/` are ignored.
pub fn check_match(etag: &str, if_match: Option<&str>) -> Result<()> {
    let bare = |t: &str| {
        t.trim()
            .trim_start_matches("W/")
            .trim_matches('"')
            .to_owned()
    };
    match if_match {
        Some(m) if bare(m) != bare(etag) => Err(access_stale()),
        _ => Ok(()),
    }
}

fn if_match(headers: &HeaderMap) -> Option<String> {
    headers
        .get(header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned)
}

const SPACE_GET: &str = "Read who can open space key and every page of it that is not restricted: grants (each a \
principal key such as everyone, person:<uuid>, department:<uuid>, team:<uuid>, group:<uuid> or role:<name>, with a \
level view < comment < edit < admin, its current label, and gone for a unit that no longer exists), my_level and \
can_manage. Needs view on the space (403 docs_level_required when you see it only through some of its pages, 404 \
not_found when you see none). Answers etag in the body and the ETag header; send it back when you change the list.";

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}/access", operation_id = "docs.space_access_get", tag = "docs",
    summary = "Read who can open a space", description = SPACE_GET,
    params(("key" = String, Path)), responses((status = 200, body = SpaceAccessOut)))]
async fn space_access_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
) -> Result<Response> {
    caller.read()?;
    let a = acl::space(&state, &caller, &key).await?;
    a.require(Level::View)?;
    let out = describe_space(&state, &a).await?;
    Ok((acl::cache_headers(&out.etag), Json(out)).into_response())
}

async fn describe_space(state: &AppState, a: &SpaceAccess) -> Result<SpaceAccessOut> {
    let mut conn = state.db()?.pool().acquire().await?;
    let grants = grants::list(&mut conn, state, a.acl_id).await?;
    let etag = space_etag(&mut conn, a.space_id).await?;
    Ok(SpaceAccessOut {
        grants,
        my_level: a.level,
        can_manage: a.level == Some(Level::Admin),
        etag,
        stored_pending: false,
    })
}

/// The space list's etag: its id and its grants.
pub async fn space_etag(conn: &mut PgConnection, space: Uuid) -> Result<String> {
    let (acl_id, grants): (Uuid, String) = sqlx::query_as(
        "SELECT s.acl_id, coalesce((SELECT string_agg(g.principal || '=' || g.level, ',' ORDER BY g.principal) \
                                    FROM omz.docs_acl_grants g WHERE g.acl_id = s.acl_id), '') \
         FROM omz.docs_spaces s WHERE s.id = $1",
    )
    .bind(space)
    .fetch_one(conn)
    .await?;
    Ok(acl::etag(&[acl_id.as_bytes(), grants.as_bytes()]))
}

const SPACE_PUT: &str = "Replace who can open space key (space admins): send the whole grants list, never a partial \
change, with if_match set to the etag you read (or an If-Match header; a stale one is 409 docs_access_stale). One \
admin grant must remain (409 docs_acl_no_admin) and it must cover you (409 docs_acl_lockout); a server admin may \
pass force to leave themselves out. A personal space names only its owner (409 docs_personal_space_private). New \
principals must name someone (422 docs_principal_form / docs_unknown_principals). People the change adds by person \
key hear that the space home page was shared with them. Sockets that lost access close at once.";

#[utoipa::path(put, path = "/api/v1/docs/spaces/{key}/access", operation_id = "docs.space_access_update",
    tag = "docs", summary = "Replace who can open a space", description = SPACE_PUT,
    params(("key" = String, Path)), request_body = SpaceAccessIn, responses((status = 200, body = SpaceAccessOut)))]
async fn space_access_update(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
    headers: HeaderMap,
    Json(mut body): Json<SpaceAccessIn>,
) -> Result<Response> {
    caller.write()?;
    body.if_match = body.if_match.or_else(|| if_match(&headers));
    let out = set_space_access(&state, &caller, &key, &body).await?;
    Ok((acl::cache_headers(&out.etag), Json(out)).into_response())
}

/// The change behind `PUT /spaces/{key}/access`. It reaches every page of the space: unrestricted pages inherit
/// the list, and space admins administer every page.
pub async fn set_space_access(
    state: &AppState,
    caller: &Caller,
    key: &str,
    body: &SpaceAccessIn,
) -> Result<SpaceAccessOut> {
    let new = grants::normalize_all(&body.grants)?;
    let written = write_space(state, caller, key, &new, body)
        .await
        .map_err(busy)?;
    if let Some(home) = written.home {
        tell(state, caller, home, &written.before, &new).await;
    }
    let a = written.access;
    publish(
        state,
        DocsEvent::Space {
            space_id: a.space_id,
            space_key: a.key.clone(),
            op: "access",
        },
    );
    tree_event(state, a.space_id, &a.key, None, written.tree_rev);
    let pages: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM omz.docs_pages WHERE space_id = $1")
        .bind(a.space_id)
        .fetch_all(state.db()?.pool())
        .await?;
    let stored_pending = live::access_changed(state, &pages).await;
    let a = acl::space(state, caller, key).await?;
    Ok(SpaceAccessOut {
        stored_pending,
        ..describe_space(state, &a).await?
    })
}

struct SpaceWritten {
    access: SpaceAccess,
    before: Vec<(String, Level)>,
    home: Option<Uuid>,
    tree_rev: i64,
}

async fn write_space(
    state: &AppState,
    caller: &Caller,
    key: &str,
    new: &[(String, Level)],
    body: &SpaceAccessIn,
) -> Result<SpaceWritten> {
    let (mut tx, a) = begin_space(state, caller, key, None).await?;
    admin_of(&a)?;
    check_space(caller, new, body.force)?;
    let home: Option<Uuid> = sqlx::query_scalar(
        "SELECT home_page_id FROM omz.docs_spaces WHERE id = $1 FOR NO KEY UPDATE",
    )
    .bind(a.space_id)
    .fetch_one(&mut *tx)
    .await?;
    check_match(
        &space_etag(&mut tx, a.space_id).await?,
        body.if_match.as_deref(),
    )?;
    grants::check_private(&mut tx, a.space_id, new).await?;
    grants::check_new(&mut tx, state, Some(a.acl_id), new).await?;
    acl::hold_for_change(&mut tx, a.acl_id).await?;
    let before = grants_of(&mut tx, a.acl_id).await?;
    grants::replace(&mut tx, a.acl_id, new, Some(caller.person_id())).await?;
    let tree_rev: i64 = sqlx::query_scalar(
        "UPDATE omz.docs_spaces SET tree_rev = tree_rev + 1 WHERE id = $1 RETURNING tree_rev",
    )
    .bind(a.space_id)
    .fetch_one(&mut *tx)
    .await?;
    let mut data = Map::new();
    data.insert("grants".to_owned(), Value::from(new.len()));
    let target = format!("space:{}", a.space_id);
    db::audit(&mut tx, caller, "docs.space_access_changed", &target, data).await?;
    tx.commit().await?;
    Ok(SpaceWritten {
        access: a,
        before,
        home,
        tree_rev,
    })
}

/// One admin grant must remain, and it must cover the caller (server admins may pass `force`).
fn check_space(caller: &Caller, new: &[(String, Level)], force: Option<bool>) -> Result<()> {
    if !new.iter().any(|g| g.1 == Level::Admin) {
        return Err(no_admin());
    }
    let forced = caller.super_admin() && force == Some(true);
    if !covers_admin(caller, new) && !forced {
        return Err(lockout());
    }
    Ok(())
}

fn covers_admin(caller: &Caller, grants: &[(String, Level)]) -> bool {
    grants
        .iter()
        .any(|(p, l)| *l == Level::Admin && caller.keys().contains(p))
}

async fn grants_of(conn: &mut PgConnection, acl: Uuid) -> Result<Vec<(String, Level)>> {
    let rows: Vec<(String, i16)> =
        sqlx::query_as("SELECT principal, level FROM omz.docs_acl_grants WHERE acl_id = $1")
            .bind(acl)
            .fetch_all(conn)
            .await?;
    Ok(rows
        .into_iter()
        .filter_map(|(p, l)| Level::from_rank(l).map(|l| (p, l)))
        .collect())
}

// After the commit; a notification that fails is logged, the access change stands.
async fn tell(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    before: &[(String, Level)],
    after: &[(String, Level)],
) {
    if let Err(error) = share::shared(state, caller, page, before, after).await {
        tracing::warn!(%page, error = %error, "share notifications failed");
    }
}

fn tree_event(state: &AppState, space: Uuid, key: &str, page: Option<Uuid>, tree_rev: i64) {
    publish(
        state,
        DocsEvent::Tree {
            space_id: space,
            space_key: key.to_owned(),
            page_id: page,
            op: "access",
            tree_rev,
        },
    );
}

const PAGE_GET: &str = "Read who can open page id: restricted (true when it has its own list), inherits_from (the \
space, or the restricted page whose list applies, null when that page is hidden from you), grants (the list in \
effect, each a principal key with a level view < comment < edit < admin), space_admins (they always have admin), \
my_level and can_manage. Needs view; a page you cannot view is 404 not_found. Answers etag in the body and the ETag \
header; send it back when you change the page's access.";

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/access", operation_id = "docs.page_access_get", tag = "docs",
    summary = "Read who can open a page", description = PAGE_GET,
    params(("id" = Uuid, Path)), responses((status = 200, body = PageAccessOut)))]
async fn page_access_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<Response> {
    caller.read()?;
    let a = acl::page(&state, &caller, id).await?;
    let out = describe_page(&state, &caller, &a).await?;
    Ok((acl::cache_headers(&out.etag), Json(out)).into_response())
}

async fn describe_page(state: &AppState, caller: &Caller, a: &PageAccess) -> Result<PageAccessOut> {
    let mut conn = state.db()?.pool().acquire().await?;
    let (id, key, name, icon, space_acl): (Uuid, String, String, Option<String>, Uuid) =
        sqlx::query_as("SELECT id, key, name, icon, acl_id FROM omz.docs_spaces WHERE id = $1")
            .bind(a.space_id)
            .fetch_one(&mut *conn)
            .await?;
    let space = SpaceRef {
        id,
        key,
        name,
        icon,
    };
    let space_admins = grants::list(&mut conn, state, space_acl)
        .await?
        .into_iter()
        .filter(|g| g.level == Level::Admin)
        .collect();
    let grants = grants::list(&mut conn, state, a.acl_id).await?;
    let etag = page_state(&mut conn, a.page_id).await?.etag;
    drop(conn);
    Ok(PageAccessOut {
        restricted: a.own_acl,
        inherits_from: inherits(state, caller, a, space).await?,
        grants,
        space_admins,
        my_level: a.level,
        can_manage: a.level == Level::Admin,
        etag,
        stored_pending: false,
    })
}

async fn inherits(
    state: &AppState,
    caller: &Caller,
    a: &PageAccess,
    space: SpaceRef,
) -> Result<Inherits> {
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM omz.docs_pages WHERE acl_id = $1 AND own_acl AND space_id = $2 LIMIT 1",
    )
    .bind(a.acl_id)
    .bind(a.space_id)
    .fetch_optional(state.db()?.pool())
    .await?;
    let Some(owner) = owner else {
        return Ok(Inherits {
            kind: "space".to_owned(),
            page: None,
            space,
        });
    };
    let page = page_reads::summaries(state, caller, &[owner], false)
        .await?
        .pop()
        .map(|p| PageRef {
            id: p.id,
            title: p.title,
            icon: p.icon,
            space_key: p.space_key,
        });
    Ok(Inherits {
        kind: "page".to_owned(),
        page,
        space,
    })
}

/// The access state a page change starts from, with its etag.
#[derive(Debug)]
pub struct PageState {
    pub acl_id: Uuid,
    pub own_acl: bool,
    pub parent_id: Option<Uuid>,
    /// The list of the page's space; a restriction never writes it.
    pub space_acl: Uuid,
    pub etag: String,
}

/// Reads [`PageState`]. Every access writer holds the space's tree lock, so a writer reads it unlocked.
pub async fn page_state(conn: &mut PgConnection, page: Uuid) -> Result<PageState> {
    let (acl_id, own_acl, parent_id, space_acl, grants, admins): (
        Uuid,
        bool,
        Option<Uuid>,
        Uuid,
        String,
        String,
    ) = sqlx::query_as(
        "SELECT p.acl_id, p.own_acl, p.parent_id, s.acl_id, \
                coalesce((SELECT string_agg(g.principal || '=' || g.level, ',' ORDER BY g.principal) \
                          FROM omz.docs_acl_grants g WHERE g.acl_id = p.acl_id), ''), \
                coalesce((SELECT string_agg(g.principal, ',' ORDER BY g.principal) \
                          FROM omz.docs_acl_grants g WHERE g.acl_id = s.acl_id AND g.level = 4), '') \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id WHERE p.id = $1",
    )
    .bind(page)
    .fetch_one(conn)
    .await?;
    let etag = acl::etag(&[
        acl_id.as_bytes(),
        &[u8::from(own_acl)],
        grants.as_bytes(),
        admins.as_bytes(),
    ]);
    Ok(PageState {
        acl_id,
        own_acl,
        parent_id,
        space_acl,
        etag,
    })
}

const PAGE_PUT: &str = "Set who can open page id (page admins): restricted true gives it its own grants (the whole \
list, replacing what it inherited; its unrestricted descendants follow), restricted false makes it inherit from its \
parent or the space again. Send if_match set to the etag you read (or an If-Match header; a stale one is 409 \
docs_access_stale). You must keep admin: through a grant that covers you, as a space admin or as a server admin \
(409 docs_acl_lockout otherwise). A personal space names only its owner (409 docs_personal_space_private). People \
the change adds by person key hear that the page was shared with them. Sockets that lost access close at once.";

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/access", operation_id = "docs.page_access_update", tag = "docs",
    summary = "Restrict a page or make it inherit again", description = PAGE_PUT,
    params(("id" = Uuid, Path)), request_body = PageAccessIn, responses((status = 200, body = PageAccessOut)))]
async fn page_access_update(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(mut body): Json<PageAccessIn>,
) -> Result<Response> {
    caller.write()?;
    body.if_match = body.if_match.or_else(|| if_match(&headers));
    let out = set_page_access(&state, &caller, id, &body).await?;
    Ok((acl::cache_headers(&out.etag), Json(out)).into_response())
}

/// One page access change: restrict to `grants` (Some) or inherit again (None), only if access still matches
/// `if_match`.
#[derive(Debug, Clone, Copy)]
pub struct Change<'a> {
    pub grants: Option<&'a [(String, Level)]>,
    pub if_match: Option<&'a str>,
}

/// The change behind `PUT /pages/{id}/access`.
pub async fn set_page_access(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    body: &PageAccessIn,
) -> Result<PageAccessOut> {
    let new = grants::normalize_all(body.grants.as_deref().unwrap_or_default())?;
    let change = Change {
        grants: body.restricted.then_some(new.as_slice()),
        if_match: body.if_match.as_deref(),
    };
    let written = write_page(state, caller, id, change).await.map_err(busy)?;
    if let Some(after) = change.grants {
        tell(state, caller, id, &written.before, after).await;
    }
    let a = &written.access;
    let tree_rev: i64 = sqlx::query_scalar("SELECT tree_rev FROM omz.docs_spaces WHERE id = $1")
        .bind(a.space_id)
        .fetch_one(state.db()?.pool())
        .await?;
    tree_event(state, a.space_id, &a.space_key, Some(id), tree_rev);
    publish(
        state,
        DocsEvent::Page {
            page_id: id,
            space_id: a.space_id,
            op: "access",
            content_rev: None,
        },
    );
    let stored_pending = live::access_changed(state, &written.touched).await;
    let a = acl::page(state, caller, id).await?;
    Ok(PageAccessOut {
        stored_pending,
        ..describe_page(state, caller, &a).await?
    })
}

struct PageWritten {
    access: PageAccess,
    before: Vec<(String, Level)>,
    touched: Vec<Uuid>,
}

async fn write_page(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    change: Change<'_>,
) -> Result<PageWritten> {
    let (mut tx, a) = begin_page(state, caller, id, None).await?;
    let a = acl::untrashed(a)?;
    a.require(Level::Admin)?;
    let now = page_state(&mut tx, id).await?;
    check_match(&now.etag, change.if_match)?;
    let before = grants_of(&mut tx, now.acl_id).await?;
    let touched = match change.grants {
        Some(g) => restrict(&mut tx, state, caller, (&a, &now), g).await?,
        None => unrestrict(&mut tx, caller, &a, &now).await?,
    };
    let mut data = Map::new();
    data.insert(
        "restricted".to_owned(),
        Value::Bool(change.grants.is_some()),
    );
    data.insert(
        "grants".to_owned(),
        Value::from(change.grants.map_or(0, <[_]>::len)),
    );
    data.insert("pages".to_owned(), Value::from(touched.len()));
    let target = format!("page:{id}");
    db::audit(&mut tx, caller, "docs.page_access_changed", &target, data).await?;
    tx.commit().await?;
    Ok(PageWritten {
        access: a,
        before,
        touched,
    })
}

// The caller stays admin: through `grants`, as a space admin or as a server admin.
fn keeps_admin(caller: &Caller, a: &PageAccess, grants: &[(String, Level)]) -> bool {
    a.sees_all || covers_admin(caller, grants)
}

async fn restrict(
    tx: &mut Tx,
    state: &AppState,
    caller: &Caller,
    (a, now): (&PageAccess, &PageState),
    g: &[(String, Level)],
) -> Result<Vec<Uuid>> {
    if !keeps_admin(caller, a, g) {
        return Err(lockout());
    }
    grants::check_private(tx, a.space_id, g).await?;
    grants::check_new(tx, state, Some(now.acl_id), g).await?;
    let by = Some(caller.person_id());
    if now.own_acl && now.acl_id != now.space_acl {
        acl::hold_for_change(tx, now.acl_id).await?;
        grants::replace(tx, now.acl_id, g, by).await?;
        let ids = sqlx::query_scalar("SELECT id FROM omz.docs_pages WHERE acl_id = $1")
            .bind(now.acl_id)
            .fetch_all(&mut **tx)
            .await?;
        return Ok(ids);
    }
    let fresh = grants::new_acl(tx, g, by).await?;
    let touched = inherit(tx, a.page_id, fresh).await?;
    sqlx::query("UPDATE omz.docs_pages SET own_acl = true WHERE id = $1")
        .bind(a.page_id)
        .execute(&mut **tx)
        .await?;
    Ok(touched)
}

// Inherits again from the parent (or the space); refused when the caller would not be admin there.
async fn unrestrict(
    tx: &mut Tx,
    caller: &Caller,
    a: &PageAccess,
    now: &PageState,
) -> Result<Vec<Uuid>> {
    if !now.own_acl {
        return Ok(Vec::new());
    }
    let (to, level): (Uuid, i16) = sqlx::query_as(
        "SELECT x.acl, coalesce((SELECT l.level FROM omz.docs_acl_levels($3) l WHERE l.acl_id = x.acl), 0)::int2 \
         FROM (SELECT coalesce((SELECT p.acl_id FROM omz.docs_pages p WHERE p.id = $1), s.acl_id) AS acl \
               FROM omz.docs_spaces s WHERE s.id = $2) x",
    )
    .bind(now.parent_id)
    .bind(a.space_id)
    .bind(caller.keys())
    .fetch_one(&mut **tx)
    .await?;
    if !a.sees_all && level < Level::Admin.rank() {
        return Err(lockout());
    }
    sqlx::query("UPDATE omz.docs_pages SET own_acl = false WHERE id = $1")
        .bind(a.page_id)
        .execute(&mut **tx)
        .await?;
    let touched = inherit(tx, a.page_id, to).await?;
    acl::hold_for_change(tx, now.acl_id).await?;
    sqlx::query("DELETE FROM omz.docs_acls WHERE id = $1 AND id <> $2")
        .bind(now.acl_id)
        .bind(now.space_acl)
        .execute(&mut **tx)
        .await?;
    Ok(touched)
}

#[derive(OpenApi)]
#[openapi(
    paths(
        space_access_get,
        space_access_update,
        page_access_get,
        page_access_update
    ),
    components(schemas(SpaceAccessOut, SpaceAccessIn, PageAccessOut, PageAccessIn, Inherits))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/spaces/{key}/access",
            get(space_access_get).put(space_access_update),
        )
        .route(
            "/api/v1/docs/pages/{id}/access",
            get(page_access_get).put(page_access_update),
        )
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use axum::http::{HeaderMap, HeaderValue, StatusCode, header};

    use super::{
        PageAccessIn, SpaceAccessIn, access_stale, check_match, if_match, lockout, no_admin,
    };

    #[test]
    fn if_match_ignores_quotes_and_weakness_and_refuses_another_tag() {
        assert!(check_match("\"ab\"", None).is_ok());
        assert!(check_match("\"ab\"", Some("ab")).is_ok());
        assert!(check_match("\"ab\"", Some(" W/\"ab\" ")).is_ok());
        let stale = check_match("\"ab\"", Some("\"cd\"")).unwrap_err();
        assert_eq!(stale.body().error.code, "docs_access_stale");
        let mut headers = HeaderMap::new();
        assert_eq!(if_match(&headers), None);
        headers.insert(header::IF_MATCH, HeaderValue::from_static("\"x\""));
        assert_eq!(if_match(&headers).as_deref(), Some("\"x\""));
    }

    #[test]
    fn refusals_carry_their_codes() {
        assert_eq!(lockout().status(), StatusCode::CONFLICT);
        assert_eq!(lockout().body().error.code, "docs_acl_lockout");
        assert_eq!(no_admin().body().error.code, "docs_acl_no_admin");
        assert_eq!(access_stale().status(), StatusCode::CONFLICT);
    }

    #[test]
    fn bodies_refuse_unknown_fields_and_take_force() {
        let page: PageAccessIn =
            serde_json::from_str(r#"{"restricted":true,"grants":[],"force":true,"if_match":"x"}"#)
                .unwrap();
        assert!(page.restricted);
        assert_eq!(page.if_match.as_deref(), Some("x"));
        assert!(serde_json::from_str::<PageAccessIn>(r#"{"restricted":false,"x":1}"#).is_err());
        let space: SpaceAccessIn = serde_json::from_str(r#"{"grants":[],"force":true}"#).unwrap();
        assert_eq!(space.force, Some(true));
        assert!(serde_json::from_str::<SpaceAccessIn>(r#"{"grants":[],"etag":"x"}"#).is_err());
    }
}
