//! Docs spaces: list, create, get, settings, archive, soft delete and restore.
//! The list holds spaces you can see at space level or through a page.
//! A new space gets its access list and an Overview home page.

use std::collections::BTreeMap;

use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use omz_docmodel::keys as key_rules;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::FromRow;
use sqlx::types::Json as SqlJson;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::acl::{self, SpaceAccess};
use crate::db::grants::{self, GrantIn};
use crate::db::{self, Tx};
use crate::error::{id_taken, level_required, space_not_found};
use crate::events;
use crate::moves::lock::{begin_space, busy, lock_spaces};
use crate::moves::lockout;
use crate::page_reads::{self, PageSummary, Paged, PersonRef};
use crate::{pages, personal};

/// A space as the caller sees it.
#[derive(Debug, Clone, Serialize, ToSchema)]
#[schema(as = DocsSpace)]
pub struct Space {
    pub id: Uuid,
    pub key: String,
    pub name: String,
    pub description: String,
    pub icon: Option<String>,
    /// team | personal | archive
    pub kind: String,
    pub home_page_id: Option<Uuid>,
    pub owner: Option<PersonRef>,
    pub created_by: Option<PersonRef>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub archived_at: Option<DateTime<Utc>>,
    /// Your space-wide level; null when you see the space only through pages shared with you.
    pub my_level: Option<Level>,
    /// True when you see only some of its pages.
    pub partial: bool,
    pub page_count: i64,
    pub starred: bool,
    pub watching: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home_page: Option<PageSummary>,
}

/// A new space.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsNewSpace)]
pub struct NewSpace {
    /// A client-minted `UUIDv7` (optional).
    pub id: Option<Uuid>,
    /// Team spaces: 2-16 characters, ^[A-Z][A-Z0-9]{1,15}$ (ignored for kind personal).
    pub key: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: String,
    pub icon: Option<String>,
    /// team (default) | personal (answers your personal space)
    pub kind: Option<String>,
    /// The initial access list; default everyone view, you admin, your department edit.
    pub grants: Option<Vec<GrantIn>>,
}

/// Space settings to change; absent fields stay.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsSpacePatch)]
pub struct SpacePatch {
    pub name: Option<String>,
    pub description: Option<String>,
    /// An empty string clears it.
    pub icon: Option<String>,
    pub home_page_id: Option<Uuid>,
    pub archived: Option<bool>,
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct SpaceFilter {
    /// Matches the name anywhere or the key as a prefix.
    pub q: Option<String>,
    /// team | personal | archive
    pub kind: Option<String>,
    pub starred: Option<bool>,
    pub include_archived: Option<bool>,
}

#[derive(FromRow)]
struct SpaceRow {
    id: Uuid,
    key: String,
    name: String,
    description: String,
    icon: Option<String>,
    kind: String,
    home_page_id: Option<Uuid>,
    owner: Option<SqlJson<PersonRef>>,
    created_by: Option<SqlJson<PersonRef>>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    archived_at: Option<DateTime<Utc>>,
    space_level: i16,
    page_count: i64,
    starred: bool,
    watching: bool,
}

const COLUMNS: &str = "s.id, s.key, s.name, s.description, s.icon, s.kind, \
    (SELECT h.id FROM omz.docs_pages h LEFT JOIN omz.docs_acl_levels($1) hm ON hm.acl_id = h.acl_id \
     WHERE h.id = s.home_page_id AND h.deleted_at IS NULL AND ($2 OR sl.level = 4 OR hm.level IS NOT NULL)) \
       AS home_page_id, \
    omz.docs_person_json(s.owner_id) AS owner, omz.docs_person_json(s.created_by) AS created_by, \
    s.created_at, s.updated_at, s.archived_at, coalesce(sl.level, 0)::int2 AS space_level, \
    (SELECT count(*) FROM omz.docs_pages p LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
     WHERE p.space_id = s.id AND p.deleted_at IS NULL AND ($2 OR sl.level = 4 OR m.level IS NOT NULL)) AS page_count, \
    EXISTS (SELECT 1 FROM omz.docs_stars x WHERE x.person_id = $3 AND x.target_kind = 'space' \
            AND x.target_id = s.id) AS starred, \
    EXISTS (SELECT 1 FROM omz.docs_watchers x WHERE x.person_id = $3 AND x.target_kind = 'space' \
            AND x.target_id = s.id) AS watching \
    FROM omz.docs_spaces s LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id";

fn space(c: &Caller, r: SpaceRow) -> Space {
    let (my_level, _) = acl::effective(c, r.space_level, r.space_level);
    Space {
        id: r.id,
        key: r.key,
        name: r.name,
        description: r.description,
        icon: r.icon,
        kind: r.kind,
        home_page_id: r.home_page_id,
        owner: r.owner.map(|j| j.0),
        created_by: r.created_by.map(|j| j.0),
        created_at: r.created_at,
        updated_at: r.updated_at,
        archived_at: r.archived_at,
        partial: my_level.is_none(),
        my_level,
        page_count: r.page_count,
        starred: r.starred,
        watching: r.watching,
        home_page: None,
    }
}

/// One page of spaces.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsSpacePage)]
pub struct SpacePage {
    pub items: Vec<Space>,
    pub next_cursor: Option<String>,
}

#[utoipa::path(get, path = "/api/v1/docs/spaces", operation_id = "docs.spaces_list", tag = "docs",
    summary = "List the spaces you can see",
    description = "List the Docs spaces you can see, newest first: spaces whose access list reaches you, and spaces \
where at least one page is shared with you (partial true, my_level null). Your own personal space is included; \
nobody else's ever is, server admins included. Filters: q (name anywhere, key prefix), kind (team, personal, \
archive), starred, include_archived (default false). Each item carries my_level, page_count (pages you can view), \
starred, watching and home_page_id. Paged with limit (1-200) and cursor.",
    params(Paged, SpaceFilter), responses((status = 200, body = SpacePage)))]
async fn spaces_list(
    State(state): State<AppState>,
    caller: Caller,
    Query(q): Query<Paged>,
    Query(f): Query<SpaceFilter>,
) -> Result<Json<SpacePage>> {
    caller.read()?;
    let page = list(&state, &caller, &q.list(), &f).await?;
    Ok(Json(SpacePage {
        items: page.items,
        next_cursor: page.next_cursor,
    }))
}

/// The spaces the caller can see, newest first, keyset on id.
pub async fn list(
    state: &AppState,
    c: &Caller,
    q: &ListQuery,
    f: &SpaceFilter,
) -> Result<Page<Space>> {
    let before = q.cursor_key::<Uuid>()?.unwrap_or(Uuid::max());
    let needle = f.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let sql = format!(
        "SELECT {COLUMNS} WHERE s.deleted_at IS NULL AND s.id < $4 AND (s.shared OR s.owner_id = $3) \
           AND ($5::text IS NULL OR s.kind = $5) AND ($6 OR s.archived_at IS NULL) \
           AND ($7::text IS NULL OR strpos(lower(s.name), lower($7)) > 0 OR starts_with(lower(s.key), lower($7))) \
           AND ($8::bool IS NOT TRUE OR EXISTS (SELECT 1 FROM omz.docs_stars x WHERE x.person_id = $3 \
                AND x.target_kind = 'space' AND x.target_id = s.id)) \
           AND ($2 OR sl.level IS NOT NULL OR EXISTS ( \
                SELECT 1 FROM omz.docs_pages p JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
                WHERE p.space_id = s.id AND p.deleted_at IS NULL)) \
         ORDER BY s.id DESC LIMIT $9"
    );
    let rows: Vec<SpaceRow> = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(c.keys())
        .bind(c.super_admin())
        .bind(c.person_id())
        .bind(before)
        .bind(f.kind.as_deref())
        .bind(f.include_archived.unwrap_or(false))
        .bind(needle)
        .bind(f.starred)
        .bind(q.fetch())
        .fetch_all(state.db()?.pool())
        .await?;
    let spaces = rows.into_iter().map(|r| space(c, r)).collect();
    Page::from_rows(spaces, q, |s: &Space| s.id)
}

/// One space as the caller sees it (404 when hidden).
pub async fn fetch(state: &AppState, c: &Caller, id: Uuid) -> Result<Space> {
    let sql = format!(
        "SELECT {COLUMNS} WHERE s.id = $4 AND s.deleted_at IS NULL AND (s.shared OR s.owner_id = $3)"
    );
    let row: SpaceRow = sqlx::query_as(sqlx::AssertSqlSafe(sql))
        .bind(c.keys())
        .bind(c.super_admin())
        .bind(c.person_id())
        .bind(id)
        .fetch_optional(state.db()?.pool())
        .await?
        .ok_or_else(space_not_found)?;
    Ok(space(c, row))
}

#[utoipa::path(get, path = "/api/v1/docs/spaces/{key}", operation_id = "docs.space_get", tag = "docs",
    summary = "Get one space with its home page",
    description = "Get the space key as you see it: name, description, icon, kind, my_level (null when you see it \
only through pages shared with you), page_count, starred, watching and home_page (its summary, when you can view \
it). Answers an ETag; send If-None-Match for 304 Not Modified. 404 not_found when the space is unknown, deleted, \
someone else's personal space, or holds nothing you can view.",
    params(("key" = String, Path)), responses((status = 200, body = Space), (status = 304, description = "Not modified")))]
async fn space_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
    headers: HeaderMap,
) -> Result<Response> {
    caller.read()?;
    let s = get_space(&state, &caller, &key).await?;
    let body = serde_json::to_vec(&s)?;
    let tag = acl::etag(&[&body]);
    if acl::not_modified(&headers, &tag) {
        return Ok((StatusCode::NOT_MODIFIED, acl::cache_headers(&tag)).into_response());
    }
    Ok((acl::cache_headers(&tag), Json(s)).into_response())
}

/// The space `key` plus its home page summary.
pub async fn get_space(state: &AppState, c: &Caller, key: &str) -> Result<Space> {
    let a = acl::space(state, c, key).await?;
    let mut s = fetch(state, c, a.space_id).await?;
    if let Some(home) = s.home_page_id {
        s.home_page = page_reads::summary(state, c, home).await.ok();
    }
    Ok(s)
}

fn key_error() -> Error {
    Error::field(
        "docs_space_key_invalid",
        "key",
        "Use 2 to 16 characters: an upper-case letter, then upper-case letters or digits, like ENG",
    )
}

/// Keys of deleted spaces stay reserved until the space is purged.
fn key_taken() -> Error {
    Error::field("docs_space_key_taken", "key", "Another space uses this key")
}

fn no_admin() -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_space_no_admin",
        message: "a space needs at least one admin grant".to_owned(),
        hint: "Add an admin grant, for example yourself as person:<your id> at level admin.",
    }
}

#[utoipa::path(post, path = "/api/v1/docs/spaces", operation_id = "docs.space_create", tag = "docs",
    summary = "Create a team space",
    description = "Create a team space with key (2-16 characters: an upper-case letter, then upper-case letters or \
digits), name (1-200), description (up to 4000) and icon. It starts with an Overview home page and the access list \
in grants, or by default everyone view, you admin and your department edit; grants must keep you an admin. kind \
personal answers your personal space instead (200, made on first use). Errors: 400 docs_space_key_invalid or \
docs_space_key_taken, 409 docs_id_taken, 422 docs_principal_form or docs_unknown_principals.",
    request_body = NewSpace, responses((status = 201, body = Space), (status = 200, body = Space)))]
async fn space_create(
    State(state): State<AppState>,
    caller: Caller,
    Json(b): Json<NewSpace>,
) -> Result<(StatusCode, Json<Space>)> {
    caller.write()?;
    let (created, s) = insert(&state, &caller, b).await?;
    if created {
        events::publish_space(&state, s.id, &s.key, "created");
    }
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(s)))
}

/// Creates a team space (true) or answers the caller's personal space (false = it existed).
pub async fn insert(state: &AppState, c: &Caller, b: NewSpace) -> Result<(bool, Space)> {
    if b.kind.as_deref() == Some("personal") {
        return personal::ensure(state, c).await;
    }
    if b.kind.as_deref().is_some_and(|k| k != "team") {
        return Err(Error::field(
            "docs_space_kind_invalid",
            "kind",
            "Use team or personal",
        ));
    }
    check_text(Some(&b.name), Some(&b.description), b.icon.as_deref())?;
    if b.name.trim().is_empty() {
        return Err(Error::field(
            "docs_name_required",
            "name",
            "A name is required",
        ));
    }
    let key = b.key.as_deref().map_or("", str::trim).to_owned();
    if !key_rules::is_team_key(key.as_bytes()) {
        return Err(key_error());
    }
    let grants = initial_grants(c, b.grants.as_deref())?;
    let id = create_space(state, c, &b, (&key, "team", None), &grants)
        .await
        .map_err(busy)?;
    Ok((true, fetch(state, c, id).await?))
}

fn initial_grants(c: &Caller, given: Option<&[GrantIn]>) -> Result<Vec<(String, Level)>> {
    let Some(given) = given else {
        return Ok(grants::space_defaults(c));
    };
    let g = grants::normalize_all(given)?;
    if !g.iter().any(|(_, l)| *l == Level::Admin) {
        return Err(no_admin());
    }
    let mine = g
        .iter()
        .any(|(p, l)| *l == Level::Admin && c.keys().contains(p));
    if !mine && !c.super_admin() {
        return Err(lockout());
    }
    Ok(g)
}

/// A client id must be a `UUIDv7`; none mints one.
pub fn v7(id: Option<Uuid>) -> Result<Uuid> {
    match id {
        None => Ok(Uuid::now_v7()),
        Some(id) if id.get_version_num() == 7 => Ok(id),
        Some(_) => Err(Error::field(
            "docs_id_invalid",
            "id",
            "Use a version 7 UUID",
        )),
    }
}

/// Inserts a space, its access list and its Overview home page in one transaction; returns its id.
pub(crate) async fn create_space(
    state: &AppState,
    c: &Caller,
    b: &NewSpace,
    (key, kind, owner): (&str, &str, Option<Uuid>),
    grants: &[(String, Level)],
) -> Result<Uuid> {
    let id = v7(b.id)?;
    let mut tx = db::begin(state).await?;
    lock_spaces(&mut tx, &[id]).await?;
    grants::check_new(&mut tx, state, None, grants).await?;
    let acl = grants::new_acl(&mut tx, grants, Some(c.person_id())).await?;
    let icon = b.icon.as_deref().filter(|i| !i.is_empty());
    let row: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO omz.docs_spaces (id, key, name, description, icon, kind, acl_id, owner_id, created_by) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING RETURNING id",
    )
    .bind(id)
    .bind(key)
    .bind(b.name.trim())
    .bind(&b.description)
    .bind(icon)
    .bind(kind)
    .bind(acl)
    .bind(owner)
    .bind(c.person_id())
    .fetch_optional(&mut *tx)
    .await?;
    let Some(row) = row else {
        return Err(taken(&mut tx, b.id).await);
    };
    let home = pages::insert_home(&mut tx, c, row, acl).await?;
    let mut data = Map::new();
    data.insert("kind".to_owned(), Value::String(kind.to_owned()));
    data.insert("grants".to_owned(), Value::from(grants.len()));
    data.insert("home_page_id".to_owned(), Value::String(home.to_string()));
    db::audit(
        &mut tx,
        c,
        "docs.space_created",
        &format!("space:{row}"),
        data,
    )
    .await?;
    tx.commit().await?;
    Ok(row)
}

async fn taken(tx: &mut Tx, id: Option<Uuid>) -> Error {
    let Some(id) = id else {
        return key_taken();
    };
    let used = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM omz.docs_spaces WHERE id = $1)",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await;
    match used {
        Ok(true) => id_taken(),
        Ok(false) => key_taken(),
        Err(e) => e.into(),
    }
}

fn check_text(name: Option<&str>, description: Option<&str>, icon: Option<&str>) -> Result<()> {
    let fields: BTreeMap<String, String> = [
        ("name", name.map(str::trim), 200),
        ("description", description, 4000),
        ("icon", icon, 64),
    ]
    .into_iter()
    .filter(|(_, v, max)| v.is_some_and(|s| s.chars().count() > *max))
    .map(|(field, _, max)| (field.to_owned(), format!("Use at most {max} characters")))
    .collect();
    if fields.is_empty() {
        return Ok(());
    }
    Err(Error::Invalid {
        code: "docs_text_too_long",
        message: "name is at most 200, description 4000 and icon 64 characters".to_owned(),
        fields,
    })
}

#[utoipa::path(patch, path = "/api/v1/docs/spaces/{key}", operation_id = "docs.space_update", tag = "docs",
    summary = "Change a space's name, description, icon, home page or archive state",
    description = "Change the settings of space key (space admins): name, description, icon (empty string clears), \
home_page_id and archived (true archives: only admins change anything in it; false unarchives). Absent fields stay; \
only fields that really change are written and audited. home_page_id must name a live page of this space that \
everyone who can view the space can view (else 422 docs_home_page_invalid). 403 docs_level_required below admin.",
    params(("key" = String, Path)), request_body = SpacePatch, responses((status = 200, body = Space)))]
async fn space_update(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
    Json(p): Json<SpacePatch>,
) -> Result<Json<Space>> {
    caller.write()?;
    admin_of(&acl::space(&state, &caller, &key).await?)?;
    check_text(
        p.name.as_deref(),
        p.description.as_deref(),
        p.icon.as_deref(),
    )?;
    let id = write_update(&state, &caller, &key, &p)
        .await
        .map_err(busy)?;
    fetch(&state, &caller, id).await.map(Json)
}

async fn write_update(state: &AppState, c: &Caller, key: &str, p: &SpacePatch) -> Result<Uuid> {
    let (mut tx, a) = begin_space(state, c, key, None).await?;
    admin_of(&a)?;
    if let Some(home) = p.home_page_id {
        check_home(&mut tx, a.space_id, home).await?;
    }
    let fields = write_settings(&mut tx, a.space_id, p).await?;
    let changed = !fields.is_empty();
    if changed {
        let mut data = Map::new();
        data.insert("fields".to_owned(), Value::from(fields));
        db::audit(
            &mut tx,
            c,
            "docs.space_updated",
            &format!("space:{}", a.space_id),
            data,
        )
        .await?;
    }
    tx.commit().await?;
    if changed {
        events::publish_space(state, a.space_id, &a.key, "updated");
    }
    Ok(a.space_id)
}

fn home_invalid() -> Error {
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_home_page_invalid",
        message: "home_page_id must name a page of this space that everyone who can view the space can view".to_owned(),
        hint: "Pick a page of this space that is not in the trash and not restricted more narrowly than the space.",
    }
}

async fn check_home(tx: &mut Tx, space: Uuid, page: Uuid) -> Result<()> {
    sqlx::query("SELECT id FROM omz.docs_pages WHERE id = $1 AND space_id = $2 FOR SHARE")
        .bind(page)
        .bind(space)
        .fetch_optional(&mut **tx)
        .await?;
    let ok: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
           WHERE p.id = $2 AND p.space_id = $1 AND p.deleted_at IS NULL \
             AND NOT EXISTS ( \
               SELECT 1 FROM omz.docs_acl_grants g WHERE g.acl_id = s.acl_id AND g.level < 4 \
                 AND NOT EXISTS (SELECT 1 FROM omz.docs_acl_grants h WHERE h.acl_id = p.acl_id \
                   AND (h.principal = g.principal OR h.principal = 'everyone'))))",
    )
    .bind(space)
    .bind(page)
    .fetch_one(&mut **tx)
    .await?;
    if ok { Ok(()) } else { Err(home_invalid()) }
}

#[derive(FromRow, Clone, PartialEq, Debug)]
struct Settings {
    name: String,
    description: String,
    icon: Option<String>,
    home_page_id: Option<Uuid>,
    archived: bool,
}

async fn write_settings(tx: &mut Tx, id: Uuid, p: &SpacePatch) -> Result<Vec<&'static str>> {
    let old: Settings = sqlx::query_as(
        "SELECT name, description, icon, home_page_id, archived_at IS NOT NULL AS archived \
         FROM omz.docs_spaces WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?;
    let new = patched(&old, p);
    let fields = changed(&old, &new);
    if fields.is_empty() {
        return Ok(fields);
    }
    sqlx::query(
        "UPDATE omz.docs_spaces SET name = $2, description = $3, icon = $4, home_page_id = $5, \
           archived_at = CASE WHEN $6 THEN coalesce(archived_at, now()) END, tree_rev = tree_rev + 1 \
         WHERE id = $1",
    )
    .bind(id)
    .bind(&new.name)
    .bind(&new.description)
    .bind(&new.icon)
    .bind(new.home_page_id)
    .bind(new.archived)
    .execute(&mut **tx)
    .await?;
    Ok(fields)
}

fn patched(old: &Settings, p: &SpacePatch) -> Settings {
    let name = p.name.as_deref().map(str::trim).filter(|n| !n.is_empty());
    let icon = match p.icon.as_deref() {
        None => old.icon.clone(),
        Some(i) => Some(i.to_owned()).filter(|i| !i.is_empty()),
    };
    Settings {
        name: name.map_or_else(|| old.name.clone(), str::to_owned),
        description: p
            .description
            .clone()
            .unwrap_or_else(|| old.description.clone()),
        icon,
        home_page_id: p.home_page_id.or(old.home_page_id),
        archived: p.archived.unwrap_or(old.archived),
    }
}

fn changed(old: &Settings, new: &Settings) -> Vec<&'static str> {
    [
        ("name", old.name != new.name),
        ("description", old.description != new.description),
        ("icon", old.icon != new.icon),
        ("home_page_id", old.home_page_id != new.home_page_id),
        ("archived", old.archived != new.archived),
    ]
    .into_iter()
    .filter(|(_, differs)| *differs)
    .map(|(n, _)| n)
    .collect()
}

/// Space admins only.
pub fn admin_of(a: &SpaceAccess) -> Result<()> {
    match a.level {
        Some(Level::Admin) => Ok(()),
        _ => Err(level_required(Level::Admin)),
    }
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct Confirm {
    /// Must equal the space key.
    pub confirm: Option<String>,
}

/// A deleted space.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsSpaceDeleted)]
pub struct Deleted {
    pub id: Uuid,
    pub deleted_at: DateTime<Utc>,
}

/// 409 `docs_personal_space_kept`: a personal space is never deleted.
pub fn personal_kept() -> Error {
    Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_personal_space_kept",
        message: "your personal space cannot be deleted".to_owned(),
        hint: "Move its pages to the trash instead; the space itself stays yours.",
    }
}

#[utoipa::path(delete, path = "/api/v1/docs/spaces/{key}", operation_id = "docs.space_delete", tag = "docs",
    summary = "Delete a space (server admins can restore it)",
    description = "Soft-delete space key with all its pages (space admins). Pass confirm equal to the key, else \
400 docs_confirm_required. The space and its pages disappear for everyone; a server admin can bring it back with \
docs.space_restore. A personal space is never deleted (409 docs_personal_space_kept). 403 docs_level_required \
below admin.",
    params(Confirm, ("key" = String, Path)), responses((status = 200, body = Deleted)))]
async fn space_delete(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
    Query(q): Query<Confirm>,
) -> Result<Json<Deleted>> {
    caller.write()?;
    let a = acl::space(&state, &caller, &key).await?;
    admin_of(&a)?;
    if a.kind == "personal" {
        return Err(personal_kept());
    }
    if q.confirm.as_deref() != Some(key.as_str()) {
        return Err(Error::BadRequest {
            code: "docs_confirm_required",
            message: format!("add ?confirm={key} to delete this space"),
        });
    }
    write_delete(&state, &caller, &key)
        .await
        .map_err(busy)
        .map(Json)
}

async fn write_delete(state: &AppState, c: &Caller, key: &str) -> Result<Deleted> {
    let (mut tx, a) = begin_space(state, c, key, None).await?;
    admin_of(&a)?;
    let at: DateTime<Utc> = sqlx::query_scalar(
        "UPDATE omz.docs_spaces SET deleted_at = now(), deleted_by = $2, tree_rev = tree_rev + 1 \
         WHERE id = $1 RETURNING deleted_at",
    )
    .bind(a.space_id)
    .bind(c.person_id())
    .fetch_one(&mut *tx)
    .await?;
    db::audit(
        &mut tx,
        c,
        "docs.space_deleted",
        &format!("space:{}", a.space_id),
        Map::new(),
    )
    .await?;
    tx.commit().await?;
    events::publish_space(state, a.space_id, &a.key, "deleted");
    Ok(Deleted {
        id: a.space_id,
        deleted_at: at,
    })
}

#[utoipa::path(post, path = "/api/v1/docs/spaces/{key}/restore", operation_id = "docs.space_restore", tag = "docs",
    summary = "Restore a deleted space (server admins)",
    description = "Bring back the deleted space key with all its pages as they were (server admins only; 403 \
otherwise). 404 not_found when no deleted space has that key. Answers the restored space.",
    params(("key" = String, Path)), responses((status = 200, body = Space)))]
async fn space_restore(
    State(state): State<AppState>,
    caller: Caller,
    Path(key): Path<String>,
) -> Result<Json<Space>> {
    caller.write()?;
    if !caller.super_admin() {
        return Err(Error::Forbidden {
            permission: "admin".to_owned(),
        });
    }
    let mut tx = db::begin(&state).await?;
    let id: Uuid = sqlx::query_scalar(
        "UPDATE omz.docs_spaces SET deleted_at = NULL, deleted_by = NULL, tree_rev = tree_rev + 1 \
         WHERE key = omz.docs_space_key($1) AND deleted_at IS NOT NULL AND shared RETURNING id",
    )
    .bind(&key)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(space_not_found)?;
    db::audit(
        &mut tx,
        &caller,
        "docs.space_restored",
        &format!("space:{id}"),
        Map::new(),
    )
    .await?;
    tx.commit().await?;
    events::publish_space(&state, id, &key, "restored");
    fetch(&state, &caller, id).await.map(Json)
}

#[derive(OpenApi)]
#[openapi(
    paths(
        spaces_list,
        space_get,
        space_create,
        space_update,
        space_delete,
        space_restore
    ),
    components(schemas(Space, NewSpace, SpacePatch, SpacePage, Deleted))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/spaces", get(spaces_list).post(space_create))
        .route(
            "/api/v1/docs/spaces/{key}",
            get(space_get).patch(space_update).delete(space_delete),
        )
        .route("/api/v1/docs/spaces/{key}/restore", post(space_restore))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use uuid::Uuid;

    use super::{Settings, SpacePatch, changed, check_text, patched, v7};

    fn failed_fields(result: omz_core::Result<()>) -> Vec<String> {
        match result {
            Err(omz_core::Error::Invalid { fields, .. }) => fields.into_keys().collect(),
            other => panic!("expected an invalid field, got {other:?}"),
        }
    }

    fn old() -> Settings {
        Settings {
            name: "Eng".to_owned(),
            description: "d".to_owned(),
            icon: Some("x".to_owned()),
            home_page_id: None,
            archived: false,
        }
    }

    #[test]
    fn a_patch_changes_only_what_it_names() {
        let same = patched(&old(), &SpacePatch::default());
        assert_eq!(changed(&old(), &same).len(), 0);
        let p = SpacePatch {
            name: Some("  ".to_owned()),
            icon: Some(String::new()),
            archived: Some(true),
            home_page_id: Some(Uuid::nil()),
            description: Some("e".to_owned()),
        };
        let new = patched(&old(), &p);
        assert_eq!(new.name, "Eng");
        assert_eq!(new.icon, None);
        assert_eq!(
            changed(&old(), &new),
            vec!["description", "icon", "home_page_id", "archived"]
        );
        let renamed = patched(
            &old(),
            &SpacePatch {
                name: Some(" Ops ".to_owned()),
                ..SpacePatch::default()
            },
        );
        assert_eq!(changed(&old(), &renamed), vec!["name"]);
        assert_eq!(renamed.name, "Ops");
    }

    #[test]
    fn lengths_and_ids_are_checked_before_sql() {
        assert!(
            check_text(
                Some(&"a".repeat(200)),
                Some(&"d".repeat(4000)),
                Some(&"i".repeat(64))
            )
            .is_ok()
        );
        assert_eq!(
            failed_fields(check_text(Some(&"a".repeat(201)), None, None)),
            ["name"]
        );
        assert_eq!(
            failed_fields(check_text(None, Some(&"d".repeat(4001)), None)),
            ["description"]
        );
        assert_eq!(
            failed_fields(check_text(None, None, Some(&"i".repeat(65)))),
            ["icon"]
        );
        assert_eq!(
            failed_fields(check_text(
                Some(&"a".repeat(201)),
                None,
                Some(&"i".repeat(65))
            )),
            ["icon", "name"]
        );
        assert_eq!(v7(None).unwrap().get_version_num(), 7);
        let id = Uuid::now_v7();
        assert_eq!(v7(Some(id)).unwrap(), id);
        assert!(v7(Some(Uuid::new_v4())).is_err());
    }
}
