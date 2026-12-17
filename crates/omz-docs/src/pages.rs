//! Pages: create from Markdown, HTML, JSON or a template; read in every format with its metadata;
//! and the metadata patch.
//! Content saves after creation go through `docs.page_content_put` and `docs.page_ops`.

use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::{AppState, Error, Result};
use omz_docmodel::{Doc, Heading, HtmlOpts, Node, SchemaError};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::FromRow;
use sqlx::types::Json as SqlJson;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, Tx, acl};
use crate::error::{id_retired, id_taken, page_not_found};
use crate::limits::{MAX_BODY_BYTES, MAX_CONTENT_BYTES, MAX_TITLE};
use crate::m3::mentions;
use crate::me::SpaceRef;
use crate::moves::lock::{begin_space, busy, fits_under};
use crate::moves::{Placement, placement_in, slot};
use crate::page_reads::{self, PageRef, PageSummary, PersonRef};
use crate::spaces::v7;
use crate::{events, recent, templates, trash};

const WIDTHS: [&str; 3] = ["narrow", "wide", "full"];

/// How `content` is written.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = DocsContentFormat)]
pub enum Format {
    /// `ProseMirror` JSON as the document schema defines it.
    #[default]
    Json,
    /// A Markdown string.
    Markdown,
    /// An HTML string.
    Html,
}

/// A new page.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsNewPage)]
pub struct NewPage {
    /// A client-minted `UUIDv7` (optional).
    pub id: Option<Uuid>,
    pub space_key: String,
    /// Null or absent: the top of the space.
    pub parent_id: Option<Uuid>,
    pub after_id: Option<Uuid>,
    pub before_id: Option<Uuid>,
    pub title: Option<String>,
    pub icon: Option<String>,
    /// narrow (default) | wide | full
    pub width: Option<String>,
    /// Start from this template (its content; `content` is then ignored).
    pub template_id: Option<Uuid>,
    #[schema(value_type = Option<Object>)]
    pub content: Option<Value>,
    #[serde(default)]
    pub format: Format,
}

/// Page metadata to change; absent fields stay.
#[derive(Debug, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = DocsPagePatch)]
pub struct PagePatch {
    pub title: Option<String>,
    /// An empty string clears it.
    pub icon: Option<String>,
    /// narrow | wide | full
    pub width: Option<String>,
    /// true marks the page verified by you now; false clears it.
    pub verified: Option<bool>,
    /// Page admins: the person who owns the page.
    pub owner_id: Option<Uuid>,
    /// current | archived
    pub status: Option<String>,
}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct PageQuery {
    /// json (default) | markdown | html | text | none
    pub format: Option<String>,
    /// false = do not record a visit.
    pub visit: Option<bool>,
    /// Only this block (a heading: its whole section).
    pub block: Option<String>,
}

/// Who verified a page and when.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsVerified)]
pub struct Verified {
    pub at: DateTime<Utc>,
    pub by: Option<PersonRef>,
}

/// A page with its metadata and content.
#[derive(Debug, Serialize, ToSchema)]
#[schema(as = DocsPage)]
pub struct DocPage {
    #[serde(flatten)]
    pub summary: PageSummary,
    pub space: SpaceRef,
    /// Root first; ancestors you cannot view are skipped.
    pub ancestors: Vec<PageRef>,
    pub width: String,
    pub verified: Option<Verified>,
    pub owner: Option<PersonRef>,
    pub created_by: Option<PersonRef>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub content_rev: i64,
    #[schema(value_type = Vec<Object>)]
    pub outline: Vec<Heading>,
    pub my_level: Level,
    pub starred: bool,
    pub watching: bool,
    pub format: String,
    #[schema(value_type = Object)]
    pub content: Value,
    pub schema_version: u64,
}

fn bad(code: &'static str, message: &str) -> Error {
    Error::BadRequest {
        code,
        message: message.to_owned(),
    }
}

/// A document refused by the schema: `400 docs_invalid_content`, naming the node.
pub fn invalid_content(e: &SchemaError) -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "docs_invalid_content",
        message: format!(
            "content does not fit the document schema: {} (at {})",
            e.message, e.path
        ),
        hint: "Fix the node at that path, or send Markdown with format markdown.",
    }
}

fn too_large() -> Error {
    Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "docs_content_too_large",
        message: format!("a page holds at most {MAX_CONTENT_BYTES} bytes of content"),
        hint: "Split the page into child pages.",
    }
}

/// The document `content` (in `format`) describes.
pub fn parse(format: Format, content: Value) -> Result<Doc> {
    let text = |v: Value| {
        v.as_str().map(str::to_owned).ok_or_else(|| {
            bad(
                "docs_invalid_content",
                "content must be a string for markdown and html",
            )
        })
    };
    match format {
        Format::Json => omz_docmodel::validate(content).map_err(|e| invalid_content(&e)),
        Format::Markdown => Ok(omz_docmodel::from_markdown(&text(content)?)),
        Format::Html => Ok(omz_docmodel::from_html(&text(content)?)),
    }
}

/// A stored document read leniently: what does not parse reads as an empty page.
pub fn lenient(json: Value) -> Doc {
    omz_docmodel::repair(
        serde_json::from_value::<Node>(json).unwrap_or_else(|_| Doc::empty().into_node()),
    )
}

/// What a page row stores of its document.
#[derive(Debug, Clone, PartialEq)]
pub struct Prepared {
    pub json: Value,
    pub text: String,
    pub outline: Value,
}

/// The stored columns of `doc`, refused when it is larger than a page holds.
pub fn prepare(doc: &Doc) -> Result<Prepared> {
    omz_docmodel::check_tables(doc, None).map_err(|e| invalid_content(&e))?;
    let json = doc.to_json();
    if json.to_string().len() > MAX_CONTENT_BYTES {
        return Err(too_large());
    }
    Ok(Prepared {
        json,
        text: omz_docmodel::to_text(doc),
        outline: serde_json::to_value(omz_docmodel::outline(doc))?,
    })
}

/// Title at most 500 and icon at most 64 characters.
pub fn check_lengths(title: Option<&str>, icon: Option<&str>) -> Result<()> {
    if title.is_some_and(|t| t.trim().chars().count() > MAX_TITLE) {
        return Err(Error::field(
            "docs_text_too_long",
            "title",
            "Use at most 500 characters",
        ));
    }
    if icon.is_some_and(|i| i.chars().count() > 64) {
        return Err(Error::field(
            "docs_text_too_long",
            "icon",
            "Use at most 64 characters",
        ));
    }
    Ok(())
}

fn checked_width(width: Option<&str>) -> Result<&str> {
    let width = width.unwrap_or("narrow");
    if WIDTHS.contains(&width) {
        Ok(width)
    } else {
        Err(Error::field(
            "docs_width_invalid",
            "width",
            "Use narrow, wide or full",
        ))
    }
}

#[utoipa::path(post, path = "/api/v1/docs/pages", operation_id = "docs.page_create", tag = "docs",
    summary = "Create a page from Markdown, HTML, JSON or a template",
    description = "Create a page in space_key: under parent_id (null = the top level), placed after_id or \
before_id among the siblings you can view there (default last), with title, icon, width (narrow, wide, full) and \
content in format markdown (a string), html (a string) or json (ProseMirror JSON as the document schema defines \
it). template_id starts it from a template instead (content is then ignored). Needs edit on the parent, or on the \
space for a top-level page. The page inherits the parent's access. id may be a client-minted UUIDv7. Errors: 400 \
docs_invalid_content, 409 docs_id_taken, 409 docs_id_retired (a page deleted forever had that id), 422 \
docs_tree_too_deep, 503 docs_tree_busy (retry). Was POST /spaces/{key}/pages in v0.1.",
    request_body = NewPage, responses((status = 201, body = DocPage)))]
async fn page_create(
    State(state): State<AppState>,
    caller: Caller,
    Json(b): Json<NewPage>,
) -> Result<(StatusCode, Json<DocPage>)> {
    caller.write()?;
    create(&state, &caller, b)
        .await
        .map(|p| (StatusCode::CREATED, Json(p)))
}

/// Creates a page and answers it without content (format none).
pub async fn create(state: &AppState, caller: &Caller, mut b: NewPage) -> Result<DocPage> {
    let width = checked_width(b.width.as_deref())?.to_owned();
    check_lengths(b.title.as_deref(), b.icon.as_deref())?;
    let content = b.content.take().filter(|_| b.template_id.is_none());
    let doc = content.map(|v| parse(b.format, v)).transpose()?;
    let prepared = doc.as_ref().map(prepare).transpose()?;
    let id = v7(b.id)?;
    let space = write_new(state, caller, id, &b, (&width, prepared))
        .await
        .map_err(busy)?;
    events::publish_tree(state, space, Some(id), "created").await;
    if let Some(doc) = doc
        && let Err(e) = mentions::body_saved(state, caller, id, &doc).await
    {
        tracing::warn!(page = %id, error = %e, "mention notices of a new page failed");
    }
    read(state, caller, id, &bare()).await
}

fn bare() -> PageQuery {
    PageQuery {
        format: Some("none".to_owned()),
        visit: Some(false),
        block: None,
    }
}

async fn write_new(
    state: &AppState,
    c: &Caller,
    id: Uuid,
    b: &NewPage,
    (width, prepared): (&str, Option<Prepared>),
) -> Result<Uuid> {
    let template_space = templates::space_of(state, b.template_id).await?;
    let (mut tx, space) = begin_space(state, c, &b.space_key, template_space).await?;
    let prepared = match b.template_id {
        Some(t) => prepare(&templates::use_in(&mut tx, c, t, &space).await?)?,
        None => match prepared {
            Some(p) => p,
            None => prepare(&Doc::empty())?,
        },
    };
    let at = placement_in(&mut tx, c, &space, b.parent_id).await?;
    fits_under(&mut tx, at.parent_id, 0).await?;
    let position = slot(&mut tx, c, &at, (b.after_id, b.before_id), None).await?;
    let title = b.title.as_deref().map_or("", str::trim);
    let icon = b.icon.as_deref().filter(|i| !i.is_empty());
    insert_row(
        &mut tx,
        c,
        &at,
        (id, title, icon, width, &position),
        &prepared,
    )
    .await?;
    let mut data = Map::new();
    data.insert(
        "space_id".to_owned(),
        Value::String(at.space_id.to_string()),
    );
    if let Some(t) = b.template_id {
        data.insert("template_id".to_owned(), Value::String(t.to_string()));
    }
    db::audit(&mut tx, c, "docs.page_created", &format!("page:{id}"), data).await?;
    tx.commit().await?;
    Ok(at.space_id)
}

/// A page row's columns as `insert_row` takes them: id, title, icon, width, position.
pub type RowFields<'a> = (Uuid, &'a str, Option<&'a str>, &'a str, &'a str);

/// Inserts a page row under the tree lock; a used id is `409 docs_id_taken`, a retired one `409 docs_id_retired`.
pub async fn insert_row(
    tx: &mut Tx,
    c: &Caller,
    at: &Placement,
    row: RowFields<'_>,
    p: &Prepared,
) -> Result<()> {
    let (id, title, icon, width, position) = row;
    let inserted = sqlx::query(
        "INSERT INTO omz.docs_pages (id, space_id, parent_id, position, title, icon, width, acl_id, owner_id, \
           created_by, created_api_key_id, created_via_agent, updated_by, updated_api_key_id, updated_via_agent, \
           content_json, content_text, outline, content_rev) \
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $11, $9, $10, $11, $12, $13, $14, 1 \
         WHERE NOT EXISTS (SELECT 1 FROM omz.docs_purged_page_ids r WHERE r.id = $1) \
         ON CONFLICT (id) DO NOTHING",
    )
    .bind(id)
    .bind(at.space_id)
    .bind(at.parent_id)
    .bind(position)
    .bind(title)
    .bind(icon)
    .bind(width)
    .bind(at.acl_id)
    .bind(c.person_id())
    .bind(c.api_key_id())
    .bind(c.via_agent())
    .bind(&p.json)
    .bind(&p.text)
    .bind(&p.outline)
    .execute(&mut **tx)
    .await?;
    if inserted.rows_affected() == 0 {
        return Err(not_inserted(tx, id).await);
    }
    Ok(())
}

async fn not_inserted(tx: &mut Tx, id: Uuid) -> Error {
    let retired = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS (SELECT 1 FROM omz.docs_purged_page_ids WHERE id = $1)",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await;
    match retired {
        Ok(true) => id_retired(),
        Ok(false) => id_taken(),
        Err(e) => e.into(),
    }
}

/// A new space's Overview home page, in the space's transaction.
pub async fn insert_home(tx: &mut Tx, c: &Caller, space_id: Uuid, acl_id: Uuid) -> Result<Uuid> {
    let at = Placement {
        space_id,
        space_key: String::new(),
        parent_id: None,
        acl_id,
    };
    let id = Uuid::now_v7();
    insert_row(
        tx,
        c,
        &at,
        (id, "Overview", None, "narrow", "a0"),
        &prepare(&Doc::empty())?,
    )
    .await?;
    sqlx::query("UPDATE omz.docs_spaces SET home_page_id = $2 WHERE id = $1")
        .bind(space_id)
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(id)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}", operation_id = "docs.page_get", tag = "docs",
    summary = "Get a page with its content as JSON, Markdown, HTML or text",
    description = "Get page id: its summary, space, ancestors (root first, hidden ones skipped), width, verified, \
owner, created_by, content_rev (send it as base_rev to docs.page_content_put), outline, my_level, starred, watching \
and content in format json (default, ProseMirror JSON), markdown, html, text or none. block limits content to one \
block (a heading: its whole section). Records a visit for docs.recent_list unless visit=false. 404 not_found when \
the page is unknown, hidden from you or in the trash.",
    params(PageQuery, ("id" = Uuid, Path)), responses((status = 200, body = DocPage)))]
async fn page_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(q): Query<PageQuery>,
) -> Result<Json<DocPage>> {
    caller.read()?;
    read(&state, &caller, id, &q).await.map(Json)
}

#[derive(FromRow)]
struct MetaRow {
    space_name: String,
    space_icon: Option<String>,
    width: String,
    verified_at: Option<DateTime<Utc>>,
    verified_by: Option<SqlJson<PersonRef>>,
    owner: Option<SqlJson<PersonRef>>,
    created_by: Option<SqlJson<PersonRef>>,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    content_rev: i64,
    content_json: Value,
    outline: Value,
    starred: bool,
    watching: bool,
}

/// One page as `docs.page_get` answers it.
pub async fn read(state: &AppState, c: &Caller, id: Uuid, q: &PageQuery) -> Result<DocPage> {
    let format = q.format.clone().unwrap_or_else(|| "json".to_owned());
    if !["json", "markdown", "html", "text", "none"].contains(&format.as_str()) {
        return Err(bad(
            "docs_format_invalid",
            "format must be json, markdown, html, text or none",
        ));
    }
    let mut snap = db::snapshot(state).await?;
    let access = acl::page_on(&mut snap, c, id).await?;
    let summary = page_reads::summaries_on(&mut *snap, c, &[id], false, false)
        .await?
        .pop()
        .ok_or_else(page_not_found)?;
    let meta: MetaRow = sqlx::query_as(
        "SELECT s.name AS space_name, s.icon AS space_icon, p.width, p.verified_at, \
                omz.docs_person_json(p.verified_by) AS verified_by, omz.docs_person_json(p.owner_id) AS owner, \
                omz.docs_person_json(p.created_by) AS created_by, p.created_at, p.updated_at, p.content_rev, \
                p.content_json, p.outline, \
                EXISTS (SELECT 1 FROM omz.docs_stars x WHERE x.person_id = $2 AND x.target_kind = 'page' \
                        AND x.target_id = p.id) AS starred, \
                EXISTS (SELECT 1 FROM omz.docs_watchers x WHERE x.person_id = $2 AND x.target_kind = 'page' \
                        AND x.target_id = p.id) AS watching \
         FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id WHERE p.id = $1",
    )
    .bind(id)
    .bind(c.person_id())
    .fetch_one(&mut *snap)
    .await?;
    snap.commit().await?;
    let ancestors = page_reads::visible_ancestors(state, c, id).await?;
    let doc = lenient(meta.content_json.clone());
    let doc = match q.block.as_deref() {
        Some(block) => section(&doc, block).ok_or_else(|| Error::NotFound { what: "block" })?,
        None => doc,
    };
    let content = render(&format, &doc);
    acl::audit_break_glass(state, c, &access).await?;
    if q.visit.unwrap_or(true) {
        recent::record(state.db()?.pool(), c.person_id(), id, false).await?;
    }
    Ok(DocPage {
        summary,
        space: SpaceRef {
            id: access.space_id,
            key: access.space_key.clone(),
            name: meta.space_name,
            icon: meta.space_icon,
        },
        ancestors,
        width: meta.width,
        verified: meta.verified_at.map(|verified_at| Verified {
            at: verified_at,
            by: meta.verified_by.map(|j| j.0),
        }),
        owner: meta.owner.map(|j| j.0),
        created_by: meta.created_by.map(|j| j.0),
        created_at: meta.created_at,
        updated_at: meta.updated_at,
        content_rev: meta.content_rev,
        outline: serde_json::from_value(meta.outline).unwrap_or_default(),
        my_level: access.level,
        starred: meta.starred,
        watching: meta.watching,
        format,
        content,
        schema_version: omz_docmodel::schema_version(),
    })
}

/// `doc` in `format` (json, markdown, html, text; anything else is null).
pub fn render(format: &str, doc: &Doc) -> Value {
    match format {
        "json" => doc.to_json(),
        "markdown" => Value::String(omz_docmodel::to_markdown(doc)),
        "html" => Value::String(omz_docmodel::to_html(doc, &HtmlOpts::default())),
        "text" => Value::String(omz_docmodel::to_text(doc)),
        _ => Value::Null,
    }
}

/// The block `block_id` alone, or, for a top-level heading, its section up to the next heading as high.
pub fn section(doc: &Doc, block_id: &str) -> Option<Doc> {
    let blocks = doc.blocks();
    let Some(i) = blocks.iter().position(|b| b.block_id() == Some(block_id)) else {
        return doc.find_block(block_id).map(|n| wrap(vec![n.clone()]));
    };
    let level = |n: &Node| n.attrs.get("level").and_then(Value::as_u64).unwrap_or(1);
    let head = blocks.get(i)?;
    if head.kind != "heading" {
        return Some(wrap(vec![head.clone()]));
    }
    let top = level(head);
    let rest = blocks.get(i + 1..).unwrap_or_default();
    let end = rest
        .iter()
        .position(|b| b.kind == "heading" && level(b) <= top)
        .map_or(blocks.len(), |e| i + 1 + e);
    Some(wrap(blocks.get(i..end).unwrap_or_default().to_vec()))
}

fn wrap(content: Vec<Node>) -> Doc {
    omz_docmodel::repair(Node::element("doc", Map::new(), content))
}

#[utoipa::path(patch, path = "/api/v1/docs/pages/{id}", operation_id = "docs.page_update", tag = "docs",
    summary = "Change a page's title, icon, width, status, verification or owner",
    description = "Change the metadata of page id (edit; owner_id needs admin): title (up to 500 characters), icon \
(empty string clears), width (narrow, wide, full), status (current, archived), verified (true marks it verified by \
you now, false clears) and owner_id (an active person). Absent fields stay. Content is saved with \
docs.page_content_put or docs.page_ops, not here: in v0.1 docs.page_update was a PUT of content, now it is this \
PATCH, and a raw PUT on this path answers 405. Answers the page without content (format none).",
    params(("id" = Uuid, Path)), request_body = PagePatch, responses((status = 200, body = DocPage)))]
async fn page_update(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(p): Json<PagePatch>,
) -> Result<Json<DocPage>> {
    caller.write()?;
    check_patch(&p)?;
    check_owner(&state, &p).await?;
    let mut tx = db::begin(&state).await?;
    let a = acl::page_for_update_in(&mut tx, &caller, id).await?;
    a.require(needed_for(&p))?;
    write_patch(&mut tx, &caller, id, &p).await?;
    let mut data = Map::new();
    data.insert("fields".to_owned(), Value::from(patch_fields(&p)));
    db::audit(
        &mut tx,
        &caller,
        "docs.page_updated",
        &format!("page:{id}"),
        data,
    )
    .await?;
    tx.commit().await?;
    if p.title.is_some() || p.icon.is_some() {
        events::publish_tree(&state, a.space_id, Some(id), "renamed").await;
    }
    events::publish_page(&state, id, a.space_id, "meta");
    read(&state, &caller, id, &bare()).await.map(Json)
}

fn needed_for(p: &PagePatch) -> Level {
    if p.owner_id.is_some() {
        Level::Admin
    } else {
        Level::Edit
    }
}

fn check_patch(p: &PagePatch) -> Result<()> {
    if p.width.is_some() {
        checked_width(p.width.as_deref())?;
    }
    if p.status
        .as_deref()
        .is_some_and(|s| s != "current" && s != "archived")
    {
        return Err(Error::field(
            "docs_status_invalid",
            "status",
            "Use current or archived",
        ));
    }
    check_lengths(p.title.as_deref(), p.icon.as_deref())
}

async fn check_owner(state: &AppState, p: &PagePatch) -> Result<()> {
    let Some(owner) = p.owner_id else {
        return Ok(());
    };
    let ok: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM omz.people WHERE id = $1 AND active)")
            .bind(owner)
            .fetch_one(state.db()?.pool())
            .await?;
    if ok {
        Ok(())
    } else {
        Err(Error::field(
            "docs_owner_invalid",
            "owner_id",
            "Choose an active person",
        ))
    }
}

async fn write_patch(tx: &mut Tx, c: &Caller, id: Uuid, p: &PagePatch) -> Result<()> {
    sqlx::query(
        "UPDATE omz.docs_pages SET title = coalesce(btrim($2), title), \
           icon = CASE WHEN $3::text IS NULL THEN icon ELSE nullif($3, '') END, \
           width = coalesce($4, width), \
           verified_at = CASE WHEN $5::bool IS NULL THEN verified_at WHEN $5 THEN now() END, \
           verified_by = CASE WHEN $5::bool IS NULL THEN verified_by WHEN $5 THEN $6 END, \
           owner_id = coalesce($7, owner_id), status = coalesce($8, status), \
           updated_by = $6, updated_api_key_id = $9, updated_via_agent = $10 \
         WHERE id = $1",
    )
    .bind(id)
    .bind(p.title.as_deref())
    .bind(p.icon.as_deref())
    .bind(p.width.as_deref())
    .bind(p.verified)
    .bind(c.person_id())
    .bind(p.owner_id)
    .bind(p.status.as_deref())
    .bind(c.api_key_id())
    .bind(c.via_agent())
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn patch_fields(p: &PagePatch) -> Vec<&'static str> {
    [
        ("title", p.title.is_some()),
        ("icon", p.icon.is_some()),
        ("width", p.width.is_some()),
        ("verified", p.verified.is_some()),
        ("owner_id", p.owner_id.is_some()),
        ("status", p.status.is_some()),
    ]
    .into_iter()
    .filter(|(_, set)| *set)
    .map(|(n, _)| n)
    .collect()
}

/// `PUT /pages/{id}` was v0.1's content save.
async fn page_put_moved() -> Error {
    Error::Domain {
        status: StatusCode::METHOD_NOT_ALLOWED,
        code: "docs_method_moved",
        message: "PUT /api/v1/docs/pages/{id} no longer saves content".to_owned(),
        hint: "use docs.page_content_put (PUT /api/v1/docs/pages/{id}/content) for content, docs.page_update \
               (PATCH) for metadata",
    }
}

#[derive(OpenApi)]
#[openapi(
    paths(page_create, page_get, page_update),
    components(schemas(NewPage, PagePatch, DocPage, Verified, Format))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages", post(page_create))
        .route(
            "/api/v1/docs/pages/{id}",
            get(page_get)
                .patch(page_update)
                .put(page_put_moved)
                .delete(trash::page_trash),
        )
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

#[cfg(test)]
mod tests {
    use omz_docmodel::Doc;
    use serde_json::{Value, json};

    use super::{
        Format, PagePatch, check_lengths, check_patch, checked_width, lenient, needed_for, parse,
        patch_fields, prepare, render, section,
    };
    use crate::caller::Level;
    use crate::limits::MAX_CONTENT_BYTES;

    fn failed_fields(result: omz_core::Result<()>) -> Vec<String> {
        match result {
            Err(omz_core::Error::Invalid { fields, .. }) => fields.into_keys().collect(),
            other => panic!("expected an invalid field, got {other:?}"),
        }
    }

    fn doc() -> Doc {
        parse(
            Format::Json,
            json!({"type": "doc", "content": [
                {"type": "heading", "attrs": {"level": 1, "blockId": "blk-h1"}, "content": [{"type": "text", "text": "A"}]},
                {"type": "paragraph", "attrs": {"blockId": "blk-p1"}, "content": [{"type": "text", "text": "a"}]},
                {"type": "heading", "attrs": {"level": 2, "blockId": "blk-h2"}, "content": [{"type": "text", "text": "B"}]},
                {"type": "paragraph", "attrs": {"blockId": "blk-p2"}, "content": [{"type": "text", "text": "b"}]},
                {"type": "heading", "attrs": {"level": 1, "blockId": "blk-h3"}, "content": [{"type": "text", "text": "C"}]}
            ]}),
        )
        .unwrap()
    }

    #[test]
    fn a_heading_section_runs_to_the_next_heading_as_high() {
        let d = doc();
        assert_eq!(section(&d, "blk-h1").unwrap().blocks().len(), 4);
        assert_eq!(section(&d, "blk-h2").unwrap().blocks().len(), 2);
        assert_eq!(section(&d, "blk-h3").unwrap().blocks().len(), 1);
        assert_eq!(section(&d, "blk-p1").unwrap().blocks().len(), 1);
        assert!(section(&d, "nope").is_none());
    }

    #[test]
    fn every_format_parses_and_renders() {
        let md = parse(Format::Markdown, Value::String("# Hi\n\nthere".to_owned())).unwrap();
        assert_eq!(render("text", &md), Value::String("Hi\nthere".to_owned()));
        assert!(
            render("markdown", &md)
                .as_str()
                .unwrap()
                .starts_with("# Hi")
        );
        assert!(render("html", &md).as_str().unwrap().contains("<h1"));
        assert_eq!(render("json", &md), md.to_json());
        assert_eq!(render("none", &md), Value::Null);
        let html = parse(Format::Html, Value::String("<p>x</p>".to_owned())).unwrap();
        assert_eq!(render("text", &html), Value::String("x".to_owned()));
        assert!(parse(Format::Markdown, json!(1)).is_err());
        assert!(parse(Format::Json, json!({"type": "nope"})).is_err());
        assert_eq!(lenient(json!("garbage")).blocks().len(), 1);
        let p = prepare(&md).unwrap();
        assert_eq!(p.text, "Hi\nthere");
        assert_eq!(p.outline.as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn patches_are_checked_and_named() {
        assert!(check_patch(&PagePatch::default()).is_ok());
        assert!(
            check_patch(&PagePatch {
                width: Some("huge".to_owned()),
                ..PagePatch::default()
            })
            .is_err()
        );
        assert!(
            check_patch(&PagePatch {
                width: Some("wide".to_owned()),
                ..PagePatch::default()
            })
            .is_ok()
        );
        assert!(
            check_patch(&PagePatch {
                status: Some("gone".to_owned()),
                ..PagePatch::default()
            })
            .is_err()
        );
        assert!(
            check_patch(&PagePatch {
                status: Some("archived".to_owned()),
                ..PagePatch::default()
            })
            .is_ok()
        );
        assert!(
            check_patch(&PagePatch {
                status: Some("current".to_owned()),
                ..PagePatch::default()
            })
            .is_ok()
        );
        assert!(check_lengths(Some(&"t".repeat(500)), Some(&"i".repeat(64))).is_ok());
        assert_eq!(
            failed_fields(check_lengths(Some(&"t".repeat(501)), None)),
            ["title"]
        );
        assert_eq!(
            failed_fields(check_lengths(None, Some(&"i".repeat(65)))),
            ["icon"]
        );
        assert_eq!(checked_width(None).unwrap(), "narrow");
        assert_eq!(checked_width(Some("full")).unwrap(), "full");
        let p = PagePatch {
            title: Some("x".to_owned()),
            owner_id: Some(uuid::Uuid::nil()),
            ..PagePatch::default()
        };
        assert_eq!(patch_fields(&p), vec!["title", "owner_id"]);
        assert_eq!(needed_for(&p), Level::Admin);
        assert_eq!(needed_for(&PagePatch::default()), Level::Edit);
    }

    #[test]
    fn content_of_exactly_the_limit_is_stored_and_one_byte_more_is_refused() {
        let sized = |n: usize| {
            parse(
                Format::Json,
                json!({"type": "doc", "content": [{"type": "paragraph", "attrs": {"blockId": "blk-big"},
                    "content": [{"type": "text", "text": "a".repeat(n)}]}]}),
            )
            .unwrap()
        };
        let overhead = sized(1).to_json().to_string().len() - 1;
        let at = sized(MAX_CONTENT_BYTES - overhead);
        assert_eq!(at.to_json().to_string().len(), MAX_CONTENT_BYTES);
        assert!(prepare(&at).is_ok());
        let over = prepare(&sized(MAX_CONTENT_BYTES - overhead + 1)).unwrap_err();
        assert_eq!(over.body().error.code, "docs_content_too_large");
    }
}
