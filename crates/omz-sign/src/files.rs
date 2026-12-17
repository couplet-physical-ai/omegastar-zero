//! A document's PDFs: the original, the signed copy and the signing certificate.
//! OMZ keeps its own copy of the signed PDF and the certificate once a document completes,
//! and shares them through links that expire.

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::http::header::{CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use chrono::{DateTime, Duration as Days, Utc};
use omz_core::{Actor, AppState, Error, Result};
use ring::digest::{SHA256, digest};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::Row;
use tracing::{info, warn};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use crate::api::{Caller, List, Need, caller};
use crate::documents::{fetch, number};
use crate::engine;
use crate::model::{DocumentStatus, Person, Share, StoredFile, id_text, invalid};

pub(crate) const SHARED_PATH: &str = "/api/v1/sign/shared/{token}";

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/sign/documents/{id}/file", get(file))
        .route(
            "/api/v1/sign/documents/{id}/shares",
            get(list_shares).post(create_share),
        )
        .route("/api/v1/sign/shares/{share_id}", delete(revoke_share))
        .route(SHARED_PATH, get(shared))
}

#[derive(OpenApi)]
#[openapi(paths(file, list_shares, create_share, revoke_share))]
pub(crate) struct FilesApi;

/// Which PDF of a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Original,
    #[default]
    Signed,
    Certificate,
}

impl Kind {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Original => "original",
            Self::Signed => "signed",
            Self::Certificate => "certificate",
        }
    }
}

/// How the PDF comes back.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Encoding {
    #[default]
    Pdf,
    Base64,
}

#[derive(Debug, Clone, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(crate) struct FileQuery {
    /// `original`, `signed` (default) or `certificate`.
    pub(crate) kind: Option<Kind>,
    /// `pdf` (default) answers the bytes; `base64` answers JSON, for agents.
    pub(crate) encoding: Option<Encoding>,
}

/// A PDF as JSON.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub(crate) struct EncodedFile {
    pub(crate) filename: String,
    pub(crate) content_type: String,
    pub(crate) size: usize,
    pub(crate) sha256: String,
    pub(crate) content_base64: String,
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    hex::encode(digest(&SHA256, bytes).as_ref())
}

/// A file name from a title: letters, digits, spaces and dashes.
pub(crate) fn file_name(title: &str, kind: &str) -> String {
    let clean: String = title
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || c == ' ' || c == '-' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let clean = clean.trim().trim_matches('-');
    let stem = if clean.is_empty() { "document" } else { clean };
    match kind {
        "signed" => format!("{stem} (signed).pdf"),
        "certificate" => format!("{stem} (certificate).pdf"),
        _ => format!("{stem}.pdf"),
    }
}

/// The engine's envelope item of a document.
pub(crate) fn item(value: &Value) -> Result<String> {
    value
        .get("envelopeItems")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .map(|item| id_text(item, "id"))
        .filter(|id| !id.is_empty())
        .ok_or(Error::NotFound {
            what: "document file",
        })
}

/// The bytes of `kind` from the engine.
async fn from_engine(caller: &Caller, value: &Value, kind: Kind) -> Result<Vec<u8>> {
    match kind {
        Kind::Certificate => {
            let envelope = id_text(value, "envelopeId");
            caller
                .engine
                .bytes(&format!("/envelope/{envelope}/certificate/download"), &[])
                .await
        }
        Kind::Original | Kind::Signed => {
            caller
                .engine
                .bytes(
                    &format!("/envelope/item/{}/download", item(value)?),
                    &[("version", kind.as_str().to_owned())],
                )
                .await
        }
    }
}

fn not_completed() -> Error {
    Error::Conflict {
        code: "sign_not_completed",
        message: "the document is not completed yet; everyone has to sign first".to_owned(),
    }
}

/// Keeps the signed PDF and the certificate of completed document `value` in OMZ, once.
pub(crate) async fn keep(app: &AppState, caller: &Caller, value: &Value) -> Result<()> {
    let id = number(&id_text(value, "id"))?;
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default();
    for kind in [Kind::Signed, Kind::Certificate] {
        let have: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM omz.sign_files WHERE document_id = $1 AND kind = $2)",
        )
        .bind(id)
        .bind(kind.as_str())
        .fetch_one(app.db()?.pool())
        .await?;
        if have {
            continue;
        }
        let bytes = from_engine(caller, value, kind).await?;
        sqlx::query(
            "INSERT INTO omz.sign_files (document_id, kind, owner_id, title, bytes, sha256) VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (document_id, kind) DO NOTHING",
        )
        .bind(id)
        .bind(kind.as_str())
        .bind(caller.person)
        .bind(title)
        .bind(&bytes)
        .bind(sha256(&bytes))
        .execute(app.db()?.pool())
        .await?;
        info!(
            document = id,
            kind = kind.as_str(),
            size = bytes.len(),
            "kept a completed document's PDF"
        );
    }
    Ok(())
}

async fn kept(app: &AppState, id: i64, kind: Kind) -> Result<Option<(String, Vec<u8>)>> {
    let row =
        sqlx::query("SELECT title, bytes FROM omz.sign_files WHERE document_id = $1 AND kind = $2")
            .bind(id)
            .bind(kind.as_str())
            .fetch_optional(app.db()?.pool())
            .await?;
    row.map(|row| Ok((row.try_get("title")?, row.try_get("bytes")?)))
        .transpose()
}

/// What OMZ keeps of document `id`.
pub(crate) async fn stored(app: &AppState, id: i64) -> Result<Vec<StoredFile>> {
    let rows = sqlx::query(
        "SELECT kind, octet_length(bytes)::bigint AS size, sha256, stored_at FROM omz.sign_files \
         WHERE document_id = $1 ORDER BY kind DESC",
    )
    .bind(id)
    .fetch_all(app.db()?.pool())
    .await?;
    rows.iter()
        .map(|row| {
            Ok(StoredFile {
                kind: row.try_get("kind")?,
                size: row.try_get("size")?,
                sha256: row.try_get("sha256")?,
                stored_at: row.try_get::<DateTime<Utc>, _>("stored_at")?.to_rfc3339(),
            })
        })
        .collect()
}

/// Drops what OMZ keeps of a deleted document.
pub(crate) async fn forget(app: &AppState, id: i64) -> Result<()> {
    let pool = app.db()?.pool();
    sqlx::query("DELETE FROM omz.sign_files WHERE document_id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM omz.sign_shares WHERE document_id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// Shown in the browser, or saved.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Disposition {
    Inline,
    Attachment,
}

pub(crate) fn pdf_response(bytes: Vec<u8>, name: &str, disposition: Disposition) -> Response {
    let disposition = format!(
        "{}; filename=\"{}\"",
        if disposition == Disposition::Attachment {
            "attachment"
        } else {
            "inline"
        },
        name.replace('"', "")
    );
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, "application/pdf".to_owned()),
            (CONTENT_DISPOSITION, disposition),
            (CACHE_CONTROL, "private, no-store".to_owned()),
        ],
        Body::from(bytes),
    )
        .into_response()
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/documents/{id}/file",
    operation_id = "sign.documents_file",
    tag = "sign",
    summary = "Download a document's PDF",
    description = "Downloads the original PDF, the signed PDF (completed documents; digitally signed) or the signing certificate \
                   (the audit summary). encoding=base64 answers JSON with filename, size, sha256 and content_base64, for agents.",
    params(("id" = String, Path, description = "Document id"), FileQuery),
    responses(
        (status = 200, description = "The PDF", content_type = "application/pdf"),
        (status = 200, description = "The PDF as JSON, with encoding=base64", body = EncodedFile)
    )
)]
async fn file(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Query(query): Query<FileQuery>,
) -> Result<Response> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let id = number(&id)?;
    let kind = query.kind.unwrap_or_default();
    let value = fetch(&caller, id).await?;
    let title = value
        .get("title")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let completed = DocumentStatus::of(
        value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    ) == DocumentStatus::Completed;
    let bytes = match kind {
        Kind::Original => from_engine(&caller, &value, kind).await?,
        Kind::Signed | Kind::Certificate if !completed => return Err(not_completed()),
        Kind::Signed | Kind::Certificate => {
            if let Some((_, bytes)) = kept(&app, id, kind).await? {
                bytes
            } else {
                keep(&app, &caller, &value).await?;
                kept(&app, id, kind)
                    .await?
                    .map(|(_, bytes)| bytes)
                    .ok_or(Error::NotFound {
                        what: "document file",
                    })?
            }
        }
    };
    let name = file_name(&title, kind.as_str());
    if query.encoding.unwrap_or_default() == Encoding::Base64 {
        return Ok(Json(EncodedFile {
            filename: name,
            content_type: "application/pdf".to_owned(),
            size: bytes.len(),
            sha256: sha256(&bytes),
            content_base64: STANDARD.encode(&bytes),
        })
        .into_response());
    }
    Ok(pdf_response(bytes, &name, Disposition::Inline))
}

fn share_url(server: &str, token: &str) -> String {
    format!(
        "{}/api/v1/sign/shared/{token}",
        server.trim_end_matches('/')
    )
}

/// The share links of document `id`, newest first.
pub(crate) async fn shares(app: &AppState, id: i64) -> Result<Vec<Share>> {
    let rows = sqlx::query(
        "SELECT s.id, s.token, s.created_at, s.expires_at, s.revoked_at, s.views, s.created_by, p.name, p.email \
         FROM omz.sign_shares s LEFT JOIN omz.people p ON p.id = s.created_by \
         WHERE s.document_id = $1 ORDER BY s.created_at DESC",
    )
    .bind(id)
    .fetch_all(app.db()?.pool())
    .await?;
    let server = engine::server_url(app).await?;
    rows.iter()
        .map(|row| {
            let token: String = row.try_get("token")?;
            Ok(Share {
                id: row.try_get("id")?,
                url: share_url(&server, &token),
                created_at: row.try_get::<DateTime<Utc>, _>("created_at")?.to_rfc3339(),
                expires_at: row.try_get::<DateTime<Utc>, _>("expires_at")?.to_rfc3339(),
                revoked_at: row
                    .try_get::<Option<DateTime<Utc>>, _>("revoked_at")?
                    .map(|at| at.to_rfc3339()),
                created_by: Person {
                    person_id: row.try_get("created_by")?,
                    name: row
                        .try_get::<Option<String>, _>("name")?
                        .unwrap_or_default(),
                    email: row
                        .try_get::<Option<String>, _>("email")?
                        .unwrap_or_default(),
                },
                views: row.try_get("views")?,
            })
        })
        .collect()
}

#[utoipa::path(
    get,
    path = "/api/v1/sign/documents/{id}/shares",
    operation_id = "sign.shares_list",
    tag = "sign",
    summary = "List a document's share links",
    description = "Lists the links to a completed document's signed PDF: each url (anyone holding it can view and download the PDF), \
                   when it expires, whether it was revoked, who made it and how often it was opened.",
    params(("id" = String, Path, description = "Document id")),
    responses((status = 200, description = "The share links", body = List<Share>))
)]
async fn list_shares(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
) -> Result<Json<List<Share>>> {
    let caller = caller(&app, &actor, Need::Read).await?;
    let id = number(&id)?;
    fetch(&caller, id).await?;
    Ok(Json(List {
        items: shares(&app, id).await?,
    }))
}

/// `{expires_in_days?}`.
#[derive(Debug, Clone, Default, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct ShareBody {
    /// 1 to 90; 7 when left out.
    pub(crate) expires_in_days: Option<i64>,
}

fn token() -> Result<String> {
    let mut bytes = [0_u8; 24];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|error| Error::Domain {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "sign_random",
            message: format!("cannot draw a share token: {error}"),
            hint: "Retry.",
        })?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// The expiry days asked for, checked.
pub(crate) fn expiry_days(asked: Option<i64>) -> Result<i64> {
    match asked.unwrap_or(7) {
        days @ 1..=90 => Ok(days),
        _ => Err(invalid("expires_in_days", "is 1 to 90")),
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/sign/documents/{id}/shares",
    operation_id = "sign.shares_create",
    tag = "sign",
    summary = "Make a link to a completed document's signed PDF",
    description = "Makes a link anyone can open to view and download the signed PDF of a completed document, without signing in, \
                   until it expires (expires_in_days 1 to 90, default 7) or you revoke it (sign.shares_revoke).",
    params(("id" = String, Path, description = "Document id")),
    request_body = ShareBody,
    responses((status = 201, description = "The share link", body = Share))
)]
async fn create_share(
    State(app): State<AppState>,
    actor: Actor,
    Path(id): Path<String>,
    Json(body): Json<ShareBody>,
) -> Result<(StatusCode, Json<Share>)> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let id = number(&id)?;
    let days = expiry_days(body.expires_in_days)?;
    let value = fetch(&caller, id).await?;
    if DocumentStatus::of(
        value
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    ) != DocumentStatus::Completed
    {
        return Err(not_completed());
    }
    keep(&app, &caller, &value).await?;
    let share = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO omz.sign_shares (id, document_id, token, created_by, expires_at) VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(share)
    .bind(id)
    .bind(token()?)
    .bind(caller.person)
    .bind(Utc::now() + Days::days(days))
    .execute(app.db()?.pool())
    .await?;
    let made = shares(&app, id)
        .await?
        .into_iter()
        .find(|s| s.id == share)
        .ok_or(Error::NotFound { what: "share" })?;
    Ok((StatusCode::CREATED, Json(made)))
}

#[utoipa::path(
    delete,
    path = "/api/v1/sign/shares/{share_id}",
    operation_id = "sign.shares_revoke",
    tag = "sign",
    summary = "Revoke a share link",
    description = "Stops a share link from working at once. The link stays listed as revoked; the document and its PDFs are not touched. \
                   Only the person who made the link, or someone who can see the document, may revoke it.",
    params(("share_id" = Uuid, Path, description = "Share link id")),
    responses((status = 204, description = "Revoked"))
)]
async fn revoke_share(
    State(app): State<AppState>,
    actor: Actor,
    Path(share_id): Path<Uuid>,
) -> Result<StatusCode> {
    let caller = caller(&app, &actor, Need::Write).await?;
    let document: i64 = sqlx::query_scalar("SELECT document_id FROM omz.sign_shares WHERE id = $1")
        .bind(share_id)
        .fetch_optional(app.db()?.pool())
        .await?
        .ok_or(Error::NotFound { what: "share" })?;
    fetch(&caller, document).await?;
    sqlx::query(
        "UPDATE omz.sign_shares SET revoked_at = coalesce(revoked_at, now()) WHERE id = $1",
    )
    .bind(share_id)
    .execute(app.db()?.pool())
    .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// `?download=1`.
#[derive(Debug, Clone, Default, Deserialize)]
pub(crate) struct SharedQuery {
    pub(crate) download: Option<String>,
}

/// The signed PDF behind a share token, for anyone holding it until it expires or is revoked.
async fn shared(
    State(app): State<AppState>,
    Path(token): Path<String>,
    Query(query): Query<SharedQuery>,
) -> Response {
    match open_share(&app, &token).await {
        Ok(Some((title, bytes))) => {
            let disposition = if query.download.is_some_and(|d| d != "0") {
                Disposition::Attachment
            } else {
                Disposition::Inline
            };
            pdf_response(bytes, &file_name(&title, "signed"), disposition)
        }
        Ok(None) => (
            StatusCode::NOT_FOUND,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            "This link has expired or was revoked. Ask the sender for a new one.\n",
        )
            .into_response(),
        Err(error) => {
            warn!(%error, "cannot open a shared document");
            error.into_response()
        }
    }
}

async fn open_share(app: &AppState, token: &str) -> Result<Option<(String, Vec<u8>)>> {
    let row = sqlx::query(
        "UPDATE omz.sign_shares SET views = views + 1 WHERE token = $1 AND revoked_at IS NULL AND expires_at > now() \
         RETURNING document_id",
    )
    .bind(token)
    .fetch_optional(app.db()?.pool())
    .await?;
    let Some(row) = row else { return Ok(None) };
    kept(app, row.try_get("document_id")?, Kind::Signed).await
}

#[cfg(test)]
mod tests {
    use super::{expiry_days, file_name, token};

    #[test]
    fn file_names_come_from_titles() {
        assert_eq!(file_name("Mutual NDA", "signed"), "Mutual NDA (signed).pdf");
        assert_eq!(file_name("a/b\"c", "original"), "a-b-c.pdf");
        assert_eq!(
            file_name("///", "certificate"),
            "document (certificate).pdf"
        );
    }

    #[test]
    fn shares_last_one_to_ninety_days_and_have_long_tokens() {
        assert_eq!(expiry_days(None).unwrap(), 7);
        assert_eq!(expiry_days(Some(90)).unwrap(), 90);
        assert!(expiry_days(Some(0)).is_err());
        assert!(expiry_days(Some(91)).is_err());
        let one = token().unwrap();
        assert_eq!(one.len(), 32);
        assert_ne!(one, token().unwrap());
    }
}
