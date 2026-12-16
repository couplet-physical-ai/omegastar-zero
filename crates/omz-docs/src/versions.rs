//! Versions: list, read, compare, and named snapshots. A hidden page answers exactly like an unknown one; version
//! numbers only grow (a per-page counter) and history is never rewritten.

use std::sync::Arc;

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::get;
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use omz_docmodel::{Doc, HtmlOpts, MarkdownOpts, refs, to_html, to_markdown_with, to_text};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sqlx::{FromRow, PgConnection};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, acl};
use crate::diff::{BlockChange, changes, stored_doc};

#[cfg(test)]
mod pg_tests;
mod query;

pub use query::{DiffQuery, ReadFormat, VersionQuery, VersionsQuery};

/// Longest version label, in characters.
pub const MAX_LABEL: usize = 200;

/// One immutable snapshot of a page.
#[derive(Debug, Clone, PartialEq, Serialize, ToSchema, FromRow)]
pub struct Version {
    pub number: i32,
    /// auto | named | restore | import | agent
    pub kind: String,
    pub label: Option<String>,
    /// The page title when the snapshot was taken
    pub title: String,
    /// Who took it; null when unknown
    #[schema(value_type = Option<Object>)]
    pub author: Option<Value>,
    pub via_agent: bool,
    pub restored_from: Option<i32>,
    /// The page's `content_rev` when the snapshot was taken
    pub content_rev: i64,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Versions {
    pub items: Vec<Version>,
    pub next_cursor: Option<String>,
}

/// A version with its content in the requested format.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct VersionDoc {
    #[serde(flatten)]
    pub version: Version,
    pub format: ReadFormat,
    /// `ProseMirror` doc JSON (format json), else a string
    #[schema(value_type = Object)]
    pub content: Value,
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct NamedIn {
    /// 1 to 200 characters after trimming
    pub label: String,
}

/// The right-hand side of a diff: a version number or "head".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
#[serde(untagged)]
pub enum DiffTo {
    Version(i32),
    Head(String),
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Diff {
    pub from: i32,
    /// A version number or "head"
    pub to: DiffTo,
    pub changes: Vec<BlockChange>,
    pub title_changed: bool,
}

#[derive(OpenApi)]
#[openapi(
    paths(versions_get, version_create, version_get, version_diff),
    components(schemas(
        Version,
        Versions,
        VersionDoc,
        NamedIn,
        DiffTo,
        Diff,
        BlockChange,
        ReadFormat
    ))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/pages/{id}/versions",
            get(versions_get).post(version_create),
        )
        .route("/api/v1/docs/pages/{id}/versions/{n}", get(version_get))
        .route(
            "/api/v1/docs/pages/{id}/versions/{n}/diff",
            get(version_diff),
        )
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/versions", operation_id = "docs.revisions_list", tag = "docs",
    summary = "List a page's saved versions, newest first",
    description = "The page's immutable snapshots, newest first: number, kind (auto, named, restore, import or \
agent), label, the title at the time, author, via_agent, restored_from, content_rev and created_at. Paged by number: \
limit 1 to 200 (default 50), next_cursor for the next page. Needs view on the page. Writes nothing. Errors: 400 for a \
bad cursor, 403 without docs:read, 404 for a page you cannot view.",
    params(("id" = Uuid, Path, description = "Page id"), VersionsQuery),
    responses((status = 200, body = Versions)))]
async fn versions_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(query): Query<VersionsQuery>,
) -> Result<Json<Versions>> {
    caller.read()?;
    list(&state, &caller, id, &query.into()).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/versions", operation_id = "docs.revision_create", tag = "docs",
    summary = "Save the page's current content as a named version",
    description = "Takes a named snapshot of the page as it is now (content, title, Yjs state), even when the latest \
version holds the same content. label is 1 to 200 characters after trimming. Needs edit on the page; writes an audit \
row. Returns the new version (201). Errors: 400 docs_version_label, 403 without docs:write or edit, 404 for a page \
you cannot view, 409 for a page in an archived space.",
    params(("id" = Uuid, Path, description = "Page id")), request_body = NamedIn,
    responses((status = 201, body = Version)))]
async fn version_create(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(body): Json<NamedIn>,
) -> Result<(StatusCode, Json<Version>)> {
    caller.write()?;
    let label = label(&body.label)?;
    named(&state, &caller, id, &label)
        .await
        .map(|version| (StatusCode::CREATED, Json(version)))
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/versions/{n}", operation_id = "docs.revision_get", tag = "docs",
    summary = "Read one saved version of a page as JSON, Markdown, HTML or text",
    description = "Version n with its metadata and content in format json (ProseMirror JSON, default), markdown \
(with <!-- b:ID --> block markers unless block_ids=false), html or text. Links to pages you cannot view render \
without their titles. Needs view on the page. Writes nothing. Errors: 403 without docs:read, 404 for a page you cannot \
view or a version it does not have.",
    params(("id" = Uuid, Path, description = "Page id"), ("n" = i32, Path, description = "Version number"), VersionQuery),
    responses((status = 200, body = VersionDoc)))]
async fn version_get(
    State(state): State<AppState>,
    caller: Caller,
    Path((id, n)): Path<(Uuid, i32)>,
    Query(query): Query<VersionQuery>,
) -> Result<Json<VersionDoc>> {
    caller.read()?;
    read(&state, &caller, id, n, &query).await.map(Json)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/versions/{n}/diff", operation_id = "docs.revision_diff",
    tag = "docs", summary = "Compare a saved version with another version or the current page",
    description = "Top-level blocks that differ from version n to version `against` (a number) or to the current \
content (against=head, the default), matched by block id, in reading order of the newer side: kind (added, removed, \
changed or moved), block_id, before and after (ProseMirror nodes), and for changed blocks text: word runs [\"=\" | \
\"+\" | \"-\", text]. title_changed compares the titles. Needs view on the page. Writes nothing. Errors: 400 when \
against is neither a number nor head, 403 without docs:read, 404 for a page you cannot view or a missing version.",
    params(("id" = Uuid, Path, description = "Page id"), ("n" = i32, Path, description = "Version number"), DiffQuery),
    responses((status = 200, body = Diff)))]
async fn version_diff(
    State(state): State<AppState>,
    caller: Caller,
    Path((id, n)): Path<(Uuid, i32)>,
    Query(query): Query<DiffQuery>,
) -> Result<Json<Diff>> {
    caller.read()?;
    let against = query::against(query.against.as_deref())?;
    diff(&state, &caller, id, n, against).await.map(Json)
}

const VERSION_COLUMNS: &str = "v.number, v.kind, v.label, v.title, omz.docs_person_json(v.author_id) AS author, \
     v.via_agent, v.restored_from, v.content_rev, v.created_at";

/// Access decided and rows read in one snapshot.
async fn viewing(state: &AppState, caller: &Caller, page: Uuid) -> Result<db::Tx> {
    let mut snap = db::snapshot(state).await?;
    let access = acl::page_on(&mut snap, caller, page).await?;
    access.require(Level::View)?;
    acl::audit_break_glass(state, caller, &access).await?;
    Ok(snap)
}

/// Versions of `page`, newest first, keyset on `number`.
pub async fn list(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    list: &ListQuery,
) -> Result<Versions> {
    let below = list.cursor_key::<i32>()?.unwrap_or(i32::MAX);
    let mut snap = viewing(state, caller, page).await?;
    let rows: Vec<Version> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {VERSION_COLUMNS} FROM omz.docs_page_versions v \
         WHERE v.page_id = $1 AND v.number < $2 ORDER BY v.number DESC LIMIT $3"
    )))
    .bind(page)
    .bind(below)
    .bind(list.fetch())
    .fetch_all(&mut *snap)
    .await?;
    snap.commit().await?;
    let found = Page::from_rows(rows, list, |version| version.number)?;
    Ok(Versions {
        items: found.items,
        next_cursor: found.next_cursor,
    })
}

async fn one(conn: &mut PgConnection, page: Uuid, n: i32) -> Result<(Version, Value)> {
    #[derive(FromRow)]
    struct Row {
        #[sqlx(flatten)]
        version: Version,
        content_json: Value,
    }
    let row: Option<Row> = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "SELECT {VERSION_COLUMNS}, v.content_json FROM omz.docs_page_versions v \
         WHERE v.page_id = $1 AND v.number = $2"
    )))
    .bind(page)
    .bind(n)
    .fetch_optional(conn)
    .await?;
    let row = row.ok_or(Error::NotFound { what: "version" })?;
    Ok((row.version, row.content_json))
}

/// Version `n` with its content rendered for `caller`.
pub async fn read(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    n: i32,
    query: &VersionQuery,
) -> Result<VersionDoc> {
    let mut snap = viewing(state, caller, page).await?;
    let (version, json) = one(&mut snap, page, n).await?;
    let format = query.format.unwrap_or_default();
    let content = match format {
        ReadFormat::Json => json,
        ReadFormat::Text => Value::String(to_text(&stored_doc(json))),
        ReadFormat::Markdown | ReadFormat::Html => {
            let doc = stored_doc(json);
            let titles = visible_titles(&mut snap, caller, &doc).await?;
            Value::String(render(&doc, query, titles))
        }
    };
    snap.commit().await?;
    Ok(VersionDoc {
        version,
        format,
        content,
    })
}

fn render(doc: &Doc, query: &VersionQuery, titles: Arc<Map<String, Value>>) -> String {
    let title = move |id: &str| titles.get(id).and_then(Value::as_str).map(str::to_owned);
    match query.format.unwrap_or_default() {
        ReadFormat::Html => to_html(
            doc,
            &HtmlOpts {
                page_title: Some(Arc::new(title)),
                ..HtmlOpts::default()
            },
        ),
        ReadFormat::Json | ReadFormat::Markdown | ReadFormat::Text => to_markdown_with(
            doc,
            &MarkdownOpts {
                block_ids: query.block_ids.unwrap_or(true),
                page_title: Some(&title),
            },
        ),
    }
}

/// Titles of the pages `doc` links to that `caller` can view, by id.
pub async fn visible_titles(
    conn: &mut PgConnection,
    caller: &Caller,
    doc: &Doc,
) -> Result<Arc<Map<String, Value>>> {
    let ids: Vec<Uuid> = refs(doc)
        .page_ids
        .iter()
        .filter_map(|id| Uuid::parse_str(id).ok())
        .collect();
    if ids.is_empty() {
        return Ok(Arc::new(Map::new()));
    }
    let rows: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT p.id, p.title FROM omz.docs_pages p JOIN omz.docs_spaces s ON s.id = p.space_id \
         LEFT JOIN omz.docs_acl_levels($1) m ON m.acl_id = p.acl_id \
         LEFT JOIN omz.docs_acl_levels($1) sl ON sl.acl_id = s.acl_id \
         WHERE p.id = ANY($4) AND p.deleted_at IS NULL AND s.deleted_at IS NULL \
           AND ($2 OR m.level IS NOT NULL OR sl.level = 4) AND (s.shared OR s.owner_id = $3)",
    )
    .bind(caller.keys())
    .bind(caller.super_admin())
    .bind(caller.person_id())
    .bind(&ids)
    .fetch_all(conn)
    .await?;
    Ok(Arc::new(
        rows.into_iter()
            .map(|(id, title)| (id.to_string(), Value::String(title)))
            .collect(),
    ))
}

/// The right-hand side of a comparison.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Against {
    Head,
    Version(i32),
}

/// Version `n` against version `m` or the current content.
pub async fn diff(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    n: i32,
    against: Against,
) -> Result<Diff> {
    let mut snap = viewing(state, caller, page).await?;
    let (from, from_json) = one(&mut snap, page, n).await?;
    let (to, title, to_json) = match against {
        Against::Version(m) => {
            let (version, json) = one(&mut snap, page, m).await?;
            (DiffTo::Version(m), version.title, json)
        }
        Against::Head => {
            let (title, json): (String, Value) =
                sqlx::query_as("SELECT title, content_json FROM omz.docs_pages WHERE id = $1")
                    .bind(page)
                    .fetch_one(&mut *snap)
                    .await?;
            (DiffTo::Head("head".to_owned()), title, json)
        }
    };
    snap.commit().await?;
    Ok(Diff {
        from: n,
        to,
        changes: changes(&stored_doc(from_json), &stored_doc(to_json)),
        title_changed: from.title != title,
    })
}

/// A label trimmed to 1 to [`MAX_LABEL`] characters.
pub fn label(raw: &str) -> Result<String> {
    let label = raw.trim();
    let n = label.chars().count();
    if n == 0 || n > MAX_LABEL {
        return Err(Error::Domain {
            status: StatusCode::BAD_REQUEST,
            code: "docs_version_label",
            message: "a version label is 1-200 characters".to_owned(),
            hint: "Name the version, for example \"Before the review\".",
        });
    }
    Ok(label.to_owned())
}

/// A `named` snapshot of the page's current content, title and Yjs state (its stored state and later updates).
pub async fn named(state: &AppState, caller: &Caller, page: Uuid, label: &str) -> Result<Version> {
    let mut tx = db::begin(state).await?;
    let access = acl::page_for_update_in(&mut tx, caller, page).await?;
    access.require(Level::Edit)?;
    let parts: Vec<Vec<u8>> = sqlx::query_scalar(
        "SELECT x.bytes FROM (SELECT 0 AS o, 0::bigint AS seq, state AS bytes FROM omz.docs_page_state WHERE page_id = $1 \
           UNION ALL SELECT 1, u.seq, u.\"update\" FROM omz.docs_page_updates u \
             WHERE u.page_id = $1 AND u.seq > coalesce((SELECT seq FROM omz.docs_page_state WHERE page_id = $1), 0)) x \
         ORDER BY x.o, x.seq",
    )
    .bind(page)
    .fetch_all(&mut *tx)
    .await?;
    let yjs = yrs::merge_updates_v1(parts.iter()).map_err(|error| Error::Domain {
        status: StatusCode::CONFLICT,
        code: "docs_state_unreadable",
        message: format!("the page's stored Yjs state cannot be read: {error}"),
        hint: "Edit the page once to store a fresh state, then save the version again.",
    })?;
    let version: Version = sqlx::query_as(sqlx::AssertSqlSafe(format!(
        "WITH n AS (INSERT INTO omz.docs_page_version_counters AS c (page_id, counter) \
                    VALUES ($1, coalesce((SELECT max(number) FROM omz.docs_page_versions WHERE page_id = $1), 0) + 1) \
                    ON CONFLICT (page_id) DO UPDATE SET counter = c.counter + 1 RETURNING counter), \
         v AS (INSERT INTO omz.docs_page_versions AS v (page_id, number, kind, label, title, content_json, state, \
                                                        content_rev, author_id, api_key_id, via_agent) \
               SELECT p.id, n.counter, 'named', $2, p.title, p.content_json, $3, p.content_rev, $4, $5, $6 \
               FROM omz.docs_pages p, n WHERE p.id = $1 RETURNING v.*) \
         SELECT {VERSION_COLUMNS} FROM v"
    )))
    .bind(page)
    .bind(label)
    .bind(yjs)
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .fetch_one(&mut *tx)
    .await?;
    let mut data = Map::new();
    data.insert("number".to_owned(), Value::from(version.number));
    db::audit(
        &mut tx,
        caller,
        "docs.version_named",
        &format!("page:{page}"),
        data,
    )
    .await?;
    tx.commit().await?;
    Ok(version)
}
