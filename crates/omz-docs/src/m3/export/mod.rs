//! Export: a page as markdown, HTML or print HTML, or the visible part of its subtree as a `.zip`. Reads only (no
//! audit row); page links carry titles only for pages the reader can view.

mod query;
pub mod render;
mod tree;

use axum::Router;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use omz_core::{AppState, Error, Result};
use serde_json::Value;
use utoipa::OpenApi;
use uuid::Uuid;

use crate::caller::{Caller, Level};
use crate::db::{self, acl};
use crate::error::page_not_found;
use crate::m3::attachments::disposition;
use crate::versions::visible_titles;

pub use query::ExportQuery;
pub use render::Format;

#[cfg(test)]
mod pg_tests;

/// Most pages one `.zip` export carries (the page included).
pub const MAX_PAGES: usize = 500;
/// Largest `.zip` an export builds in memory.
pub const MAX_ZIP_BYTES: usize = 64 << 20;

const CSP: &str = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:";

/// One export file.
#[derive(Debug)]
pub struct Exported {
    pub filename: String,
    pub content_type: &'static str,
    pub bytes: Vec<u8>,
    /// Some page was over the read budget; its file ends with a visible marker
    pub cut: bool,
}

#[derive(OpenApi)]
#[openapi(paths(export_get), components(schemas(Format)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/export", get(export_get))
        .with_state(state)
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/export", operation_id = "docs.page_export", tag = "docs",
    summary = "Export a page, or its subtree as a zip",
    description = "Downloads the page as a file: markdown (default; a # title line, no block ids), html (a standalone \
page) or print (standalone HTML with print rules, for printing to PDF). format=zip, or children=true with any format, \
gives the page and every descendant you can view as a .zip with one <slug>-<id>/index.<ext> per page nested like the \
tree; a hidden page's subtree is left out. Page links show titles only for pages you can view. Needs view on the \
page. The x-docs-export-cut header is true when a page was over the read limit (its file ends with a marker). Writes \
nothing. Errors: 400 for an unknown format, 403 without docs:read, 404 for a page you cannot view, 413 \
docs_too_large past 500 pages or 64 MiB.",
    params(("id" = Uuid, Path, description = "Page id"), ExportQuery),
    responses((status = 200, description = "The file, as an attachment", content_type = "application/octet-stream", body = Vec<u8>)))]
async fn export_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(query): Query<ExportQuery>,
) -> Result<Response> {
    caller.read()?;
    export(&state, &caller, id, &query).await.map(respond)
}

/// The file `GET /api/v1/docs/pages/{id}/export` serves (view).
pub async fn export(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    query: &ExportQuery,
) -> Result<Exported> {
    let access = acl::page(state, caller, id).await?;
    access.require(Level::View)?;
    acl::audit_break_glass(state, caller, &access).await?;
    let format = query.format.unwrap_or_default();
    let (kind, whole_tree) = match format {
        Format::Markdown => (render::Page::Markdown, query.children == Some(true)),
        Format::Html => (render::Page::Html, query.children == Some(true)),
        Format::Print => (render::Page::Print, query.children == Some(true)),
        Format::Zip => (render::Page::Markdown, true),
    };
    if whole_tree {
        return tree::zip(state, caller, id, kind).await;
    }
    single(state, caller, id, kind).await
}

async fn single(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    kind: render::Page,
) -> Result<Exported> {
    let mut snap = db::snapshot(state).await?;
    acl::page_on(&mut snap, caller, id).await?;
    let row: (String, String, Value, Value) = sqlx::query_as(
        "SELECT title, width, content_json, damage FROM omz.docs_pages WHERE id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&mut *snap)
    .await?
    .ok_or_else(page_not_found)?;
    let src = render::Source::new(id, row.0, &row.1, row.2, &row.3);
    let titles = visible_titles(&mut snap, caller, &src.doc).await?;
    snap.commit().await?;
    let out = render::page(kind, &src, titles);
    Ok(Exported {
        filename: format!("{}.{}", render::slug(&src.title), kind.ext()),
        content_type: kind.content_type(),
        bytes: out.into_bytes(),
        cut: src.cut,
    })
}

/// 413 `docs_too_large`: the export would pass a page or size limit.
pub fn too_large(what: String) -> Error {
    Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "docs_too_large",
        message: what,
        hint: "Export a smaller part of the tree: a page lower down, or one page without children.",
    }
}

fn respond(file: Exported) -> Response {
    let html = file.content_type.starts_with("text/html");
    let cut = if file.cut { "true" } else { "false" };
    let mut response = (
        [
            (
                header::CONTENT_TYPE,
                HeaderValue::from_static(file.content_type),
            ),
            (header::CONTENT_DISPOSITION, disposition(&file.filename)),
            (
                header::X_CONTENT_TYPE_OPTIONS,
                HeaderValue::from_static("nosniff"),
            ),
            (
                header::CACHE_CONTROL,
                HeaderValue::from_static("private, no-store"),
            ),
        ],
        file.bytes,
    )
        .into_response();
    let headers = response.headers_mut();
    headers.insert("x-docs-export-cut", HeaderValue::from_static(cut));
    if html {
        headers.insert(
            header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(CSP),
        );
    }
    response
}
