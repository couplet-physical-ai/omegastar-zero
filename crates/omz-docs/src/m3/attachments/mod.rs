//! Attachments: upload, list, page-checked download and delete. Bytes live in the blob store (`docs.blob_store`);
//! records carry only the `/api/v1/docs/attachments/{id}/content` path, and every download checks the page again.

pub mod kind;
pub mod orphan;
mod query;
mod serve;

pub use query::ContentQuery;

use axum::extract::multipart::MultipartError;
use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{delete, get};
use axum::{Json, Router};
use chrono::{DateTime, Utc};
use omz_core::page::{ListQuery, Page};
use omz_core::{AppState, Error, Result};
use serde::Serialize;
use serde_json::{Map, Value};
use sqlx::{AssertSqlSafe, FromRow, PgConnection};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::blobs::{self, sha256};
use crate::caller::{Caller, Level};
use crate::db::{self, Tx, acl};
use crate::m3::labels::Paged;

#[cfg(test)]
mod pg_tests;

/// Largest upload.
pub const MAX_UPLOAD_BYTES: usize = 64 << 20;
/// Room for the multipart framing around the largest upload.
const FORM_SLACK: usize = 64 << 10;
/// Advisory-lock namespace of "these bytes on this page".
const SAME_BYTES_LOCK: i32 = 0x0D0C_A77A;

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema, FromRow)]
pub struct Attachment {
    pub id: Uuid,
    pub page_id: Uuid,
    /// The file id, as `files/{blob_id}` in page content
    pub blob_id: Uuid,
    pub filename: String,
    pub mime: String,
    pub size: i64,
    /// Hex SHA-256 of the bytes
    pub sha256: String,
    /// Natural pixel size (images only)
    pub width: Option<i32>,
    pub height: Option<i32>,
    #[schema(value_type = Option<Object>)]
    pub created_by: Option<Value>,
    pub via_agent: bool,
    pub created_at: DateTime<Utc>,
    /// `/api/v1/docs/attachments/{id}/content`
    pub url: String,
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct Attachments {
    pub items: Vec<Attachment>,
    pub next_cursor: Option<String>,
}

/// `multipart/form-data` with one `file` part.
#[derive(Debug, ToSchema)]
pub struct UploadForm {
    /// The file, at most 64 MiB; its part's filename and Content-Type are kept (types a browser could run are not)
    #[schema(value_type = String, format = Binary)]
    pub file: String,
}

/// An upload as received.
#[derive(Debug, Clone)]
pub struct Upload {
    pub filename: Option<String>,
    pub content_type: Option<String>,
    pub bytes: Vec<u8>,
}

#[derive(OpenApi)]
#[openapi(
    paths(
        attachments_get,
        attachment_post,
        content_get,
        attachment_delete,
        file_get
    ),
    components(schemas(Attachment, Attachments, UploadForm))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route(
            "/api/v1/docs/pages/{id}/attachments",
            get(attachments_get).post(attachment_post),
        )
        .layer(DefaultBodyLimit::max(MAX_UPLOAD_BYTES + FORM_SLACK))
        .route("/api/v1/docs/attachments/{id}/content", get(content_get))
        .route(
            "/api/v1/docs/attachments/{id}",
            get(content_get).delete(attachment_delete),
        )
        .route("/api/v1/docs/pages/{id}/files/{blob_id}", get(file_get))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/attachments", operation_id = "docs.attachments_list", tag = "docs",
    summary = "List a page's attachments, newest first",
    description = "The page's live attachments, newest first: id, blob_id, filename, mime, size, sha256, width and \
height for images, created_by, via_agent, created_at and url (the download path). Needs view on the page. Paged: limit \
1 to 200 (default 50), next_cursor for the next page. Writes nothing. Errors: 400 for a bad cursor, 403 without \
docs:read, 404 for a page you cannot view.",
    params(("id" = Uuid, Path, description = "Page id"), Paged),
    responses((status = 200, body = Attachments)))]
async fn attachments_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(paged): Query<Paged>,
) -> Result<Json<Attachments>> {
    caller.read()?;
    list(&state, &caller, id, &paged.into()).await.map(Json)
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/attachments", operation_id = "docs.attachment_upload",
    tag = "docs", summary = "Upload a file to a page (up to 64 MiB)",
    description = "Stores the multipart `file` part (at most 64 MiB) and attaches it to the page; needs edit on the \
page. Image bytes get their sniffed type and pixel size whatever was declared; other files keep their declared type \
unless a browser could render or run it (HTML, XML, SVG, script), which is stored as application/octet-stream. The \
filename is cut to its last path segment. The same bytes already on the page answer 200 with that attachment \
(restored if it was deleted); new ones answer 201. Writes an audit row. Errors: 400 docs_upload_invalid, 403 without \
docs:write or edit, 404 for a page you cannot view, 409 in an archived space, 413 docs_upload_too_large.",
    params(("id" = Uuid, Path, description = "Page id")),
    request_body(content = UploadForm, content_type = "multipart/form-data"),
    responses((status = 201, body = Attachment), (status = 200, description = "Already attached", body = Attachment)))]
async fn attachment_post(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    multipart: Multipart,
) -> Result<(StatusCode, Json<Attachment>)> {
    caller.write()?;
    acl::page(&state, &caller, id).await?.require(Level::Edit)?;
    let upload = read_form(multipart).await?;
    let (created, attachment) = insert(&state, &caller, id, upload).await?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(attachment)))
}

#[utoipa::path(get, path = "/api/v1/docs/attachments/{id}/content", operation_id = "docs.attachment_get",
    tag = "docs", summary = "Download an attachment's bytes",
    description = "The attachment's bytes with its stored type. View on its page is checked on every request, and an \
attachment of a page you cannot view answers 404 like an unknown one. Raster images are served inline, everything \
else (or download=true) as an attachment; always X-Content-Type-Options nosniff and a sandboxing \
Content-Security-Policy. ETag is the content hash (304 on If-None-Match). The v0.1 path /api/v1/docs/attachments/{id} \
answers the same way, so old image links keep working. Writes nothing. Errors: 403 without docs:read, 404.",
    params(("id" = Uuid, Path, description = "Attachment id"), ContentQuery),
    responses((status = 200, description = "The bytes", content_type = "application/octet-stream", body = Vec<u8>),
              (status = 304, description = "Not modified")))]
async fn content_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(query): Query<ContentQuery>,
    headers: HeaderMap,
) -> Result<Response> {
    caller.read()?;
    let opened = serve::open(&state, &caller, serve::Wanted::Attachment(id)).await?;
    serve::serve(&state, opened, &query, &headers).await
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/files/{blob_id}", operation_id = "docs.file_get", tag = "docs",
    summary = "Download a file attached to a page by its file id",
    description = "The bytes of the page's live attachment with file id blob_id, as page content refers to images \
(files/{blob_id}). View on the page is checked on every request; an unknown file, or one not attached to this page, \
answers 404. Headers as for docs.attachment_get. Writes nothing. Errors: 403 without docs:read, 404.",
    params(("id" = Uuid, Path, description = "Page id"), ("blob_id" = Uuid, Path, description = "File id"), ContentQuery),
    responses((status = 200, description = "The bytes", content_type = "application/octet-stream", body = Vec<u8>),
              (status = 304, description = "Not modified")))]
async fn file_get(
    State(state): State<AppState>,
    caller: Caller,
    Path((id, blob_id)): Path<(Uuid, Uuid)>,
    Query(query): Query<ContentQuery>,
    headers: HeaderMap,
) -> Result<Response> {
    caller.read()?;
    let opened = serve::open(&state, &caller, serve::Wanted::File(id, blob_id)).await?;
    serve::serve(&state, opened, &query, &headers).await
}

#[utoipa::path(delete, path = "/api/v1/docs/attachments/{id}", operation_id = "docs.attachment_delete", tag = "docs",
    summary = "Delete an attachment from its page",
    description = "Removes the attachment from its page (needs edit on the page); its bytes stay while any other \
record uses them, and an upload of the same bytes brings the attachment back. Writes an audit row. Errors: 403 \
without docs:write or edit, 404 for an unknown or deleted attachment or a page you cannot view, 409 in an archived \
space.",
    params(("id" = Uuid, Path, description = "Attachment id")),
    responses((status = 204, description = "Deleted")))]
async fn attachment_delete(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    caller.write()?;
    remove(&state, &caller, id)
        .await
        .map(|()| StatusCode::NO_CONTENT)
}

/// `attachment; filename="<ascii>"; filename*=UTF-8''<pct>`.
pub fn disposition(filename: &str) -> HeaderValue {
    serve::disposition(filename, serve::Shown::Attachment)
}

/// Unknown, deleted and hidden-page attachments all answer this.
pub fn not_found() -> Error {
    Error::NotFound { what: "attachment" }
}

fn invalid(message: String) -> Error {
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "docs_upload_invalid",
        message,
        hint: "Send multipart/form-data with one part named file.",
    }
}

fn too_large() -> Error {
    Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "docs_upload_too_large",
        message: format!("an upload is at most {} MiB", MAX_UPLOAD_BYTES >> 20),
        hint: "Upload a smaller file, or link to it instead.",
    }
}

/// The one `file` part of the form; other parts are ignored.
async fn read_form(mut multipart: Multipart) -> Result<Upload> {
    let mut found = None;
    while let Some(field) = multipart
        .next_field()
        .await
        .map_err(|error| form_error(&error))?
    {
        if field.name() != Some("file") {
            continue;
        }
        if found.is_some() {
            return Err(invalid("send one part named file".to_owned()));
        }
        let filename = field.file_name().map(str::to_owned);
        let content_type = field.content_type().map(str::to_owned);
        let bytes = field
            .bytes()
            .await
            .map_err(|error| form_error(&error))?
            .to_vec();
        found = Some(Upload {
            filename,
            content_type,
            bytes,
        });
    }
    found.ok_or_else(|| invalid("the form has no part named file".to_owned()))
}

fn form_error(error: &MultipartError) -> Error {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
        return too_large();
    }
    invalid(format!(
        "the multipart body cannot be read: {}",
        error.body_text()
    ))
}

const ATTACHMENT_COLUMNS: &str = "a.id, a.page_id, a.blob_id, a.filename, a.mime, a.size_bytes AS size, \
     encode(f.sha256, 'hex') AS sha256, a.width, a.height, omz.docs_person_json(a.created_by) AS created_by, \
     a.via_agent, a.created_at, '/api/v1/docs/attachments/' || a.id || '/content' AS url";

/// The page's live attachments, newest first.
pub async fn list(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    list: &ListQuery,
) -> Result<Attachments> {
    let access = acl::page(state, caller, page).await?;
    access.require(Level::View)?;
    acl::audit_break_glass(state, caller, &access).await?;
    let before = list.cursor_key::<Uuid>()?.unwrap_or(Uuid::max());
    let rows: Vec<Attachment> = sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {ATTACHMENT_COLUMNS} FROM omz.docs_page_attachments a JOIN omz.docs_files f ON f.id = a.blob_id \
         WHERE a.page_id = $1 AND a.deleted_at IS NULL AND a.id < $2 ORDER BY a.id DESC LIMIT $3"
    )))
    .bind(page)
    .bind(before)
    .bind(list.fetch())
    .fetch_all(state.db()?.pool())
    .await?;
    let found = Page::from_rows(rows, list, |row| row.id)?;
    Ok(Attachments {
        items: found.items,
        next_cursor: found.next_cursor,
    })
}

async fn fetch(conn: &mut PgConnection, id: Uuid) -> Result<Attachment> {
    Ok(sqlx::query_as(AssertSqlSafe(format!(
        "SELECT {ATTACHMENT_COLUMNS} FROM omz.docs_page_attachments a JOIN omz.docs_files f ON f.id = a.blob_id \
         WHERE a.id = $1"
    )))
    .bind(id)
    .fetch_one(conn)
    .await?)
}

/// What an upload did to the page's attachment for its bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Created,
    Restored,
    Unchanged,
}

/// Attaches `upload` to `page` (edit); `true` when the attachment is new.
/// Access is decided under the page row, and two uploads of the same bytes to one page take turns.
pub async fn insert(
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    upload: Upload,
) -> Result<(bool, Attachment)> {
    if upload.bytes.len() > MAX_UPLOAD_BYTES {
        return Err(too_large());
    }
    let mut tx = db::begin(state).await?;
    let access = acl::page_for_update_in(&mut tx, caller, page).await?;
    access.require(Level::Edit)?;
    orphan::hold_shared(&mut tx).await?;
    let sum = sha256(&upload.bytes);
    sqlx::query("SELECT pg_advisory_xact_lock($1, hashtext($2::text || encode($3, 'hex')))")
        .bind(SAME_BYTES_LOCK)
        .bind(page)
        .bind(sum.as_slice())
        .execute(&mut *tx)
        .await?;
    let (id, outcome) = match same_bytes(&mut tx, page, &sum).await? {
        Some(found) => found,
        None => (
            attach(&mut tx, state, caller, page, &upload).await?,
            Outcome::Created,
        ),
    };
    let attachment = fetch(&mut tx, id).await?;
    let action = match outcome {
        Outcome::Created => Some("docs.attachment_created"),
        Outcome::Restored => Some("docs.attachment_restored"),
        Outcome::Unchanged => None,
    };
    if let Some(action) = action {
        let mut data = Map::new();
        data.insert("page".to_owned(), Value::String(page.to_string()));
        data.insert("size".to_owned(), Value::from(attachment.size));
        db::audit(&mut tx, caller, action, &format!("attachment:{id}"), data).await?;
    }
    tx.commit().await?;
    Ok((outcome == Outcome::Created, attachment))
}

// The page's attachment for these bytes, live first; a deleted one comes back.
async fn same_bytes(
    tx: &mut Tx,
    page: Uuid,
    sum: &blobs::Sha256Sum,
) -> Result<Option<(Uuid, Outcome)>> {
    let found: Option<(Uuid, bool)> = sqlx::query_as(
        "SELECT a.id, a.deleted_at IS NOT NULL FROM omz.docs_page_attachments a \
         JOIN omz.docs_files f ON f.id = a.blob_id WHERE a.page_id = $1 AND f.sha256 = $2 \
         ORDER BY (a.deleted_at IS NULL) DESC, a.id DESC LIMIT 1",
    )
    .bind(page)
    .bind(sum.as_slice())
    .fetch_optional(&mut **tx)
    .await?;
    let Some((id, deleted)) = found else {
        return Ok(None);
    };
    if !deleted {
        return Ok(Some((id, Outcome::Unchanged)));
    }
    sqlx::query("UPDATE omz.docs_page_attachments SET deleted_at = NULL WHERE id = $1")
        .bind(id)
        .execute(&mut **tx)
        .await?;
    Ok(Some((id, Outcome::Restored)))
}

async fn attach(
    tx: &mut Tx,
    state: &AppState,
    caller: &Caller,
    page: Uuid,
    upload: &Upload,
) -> Result<Uuid> {
    let typed = kind::classify(&upload.bytes, upload.content_type.as_deref());
    let file = blobs::save(tx, state, caller, &typed.mime, &upload.bytes).await?;
    Ok(sqlx::query_scalar(
        "INSERT INTO omz.docs_page_attachments \
           (page_id, blob_id, filename, mime, size_bytes, width, height, created_by, api_key_id, via_agent) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id",
    )
    .bind(page)
    .bind(file.id)
    .bind(kind::filename(upload.filename.as_deref()))
    .bind(&typed.mime)
    .bind(file.size_bytes)
    .bind(typed.width)
    .bind(typed.height)
    .bind(caller.person_id())
    .bind(caller.api_key_id())
    .bind(caller.via_agent())
    .fetch_one(&mut **tx)
    .await?)
}

/// Soft-deletes attachment `id` (edit on its page).
pub async fn remove(state: &AppState, caller: &Caller, id: Uuid) -> Result<()> {
    let page: Option<Uuid> = sqlx::query_scalar(
        "SELECT page_id FROM omz.docs_page_attachments WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(state.db()?.pool())
    .await?;
    let mut tx = db::begin(state).await?;
    let access = acl::page_for_update_in(&mut tx, caller, page.unwrap_or_default())
        .await
        .map_err(hidden)?;
    access.require(Level::Edit)?;
    let done = sqlx::query(
        "UPDATE omz.docs_page_attachments SET deleted_at = now() \
         WHERE id = $1 AND page_id = $2 AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(access.page_id)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(not_found());
    }
    let mut data = Map::new();
    data.insert("page".to_owned(), Value::String(access.page_id.to_string()));
    db::audit(
        &mut tx,
        caller,
        "docs.attachment_deleted",
        &format!("attachment:{id}"),
        data,
    )
    .await?;
    tx.commit().await?;
    Ok(())
}

/// A page the caller cannot see answers exactly like a missing attachment.
pub(crate) fn hidden(error: Error) -> Error {
    if matches!(error, Error::NotFound { .. }) {
        not_found()
    } else {
        error
    }
}
