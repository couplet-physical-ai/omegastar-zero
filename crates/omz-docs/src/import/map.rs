//! `docs.import_map`: where an imported source record landed, so a re-run updates it instead of adding a copy.

use axum::extract::State;
use axum::http::Uri;
use axum::routing::get;
use axum::{Json, Router};
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use sqlx::FromRow;
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;

use super::{Importer, query};

/// Source kinds, in the order a lookup without `kind` tries them.
pub const KINDS: [&str; 4] = ["page", "space", "attachment", "comment"];

/// Which source record to look up.
#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct MapQuery {
    /// The importer's source name, e.g. `confluence`.
    pub source: String,
    pub source_id: String,
    /// page | space | attachment | comment (absent: the first mapping in that order).
    pub kind: Option<String>,
}

/// Where a source record landed.
#[derive(Debug, PartialEq, Eq, Serialize, ToSchema, FromRow)]
#[schema(as = DocsImportMapping)]
pub struct Mapping {
    pub target_id: Uuid,
    /// page | space | attachment | comment
    pub kind: String,
    pub source_version: Option<i32>,
    /// Pages only, absent while the page lives: `trash` or `purged` (the mapping is then a tombstone).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted: Option<String>,
    /// Spaces only: the space's key.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// Spaces only: true once it became a personal space or was hidden; imports never write it again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handed_over: Option<bool>,
}

#[utoipa::path(get, path = "/api/v1/docs/import/map", operation_id = "docs.import_map", tag = "docs",
    summary = "Where an imported source record landed",
    description = "For importers (docs:admin): the target of source record (source, source_id), optionally of one \
kind (page, space, attachment or comment; absent: the first mapping in that order). Answers target_id, kind and \
source_version; deleted (trash or purged) for a page that is gone; key and handed_over for a space. 404 not_found \
when nothing maps there, 403 for anyone without docs:admin.",
    params(MapQuery), responses((status = 200, body = Mapping)))]
async fn import_map(State(state): State<AppState>, _: Importer, uri: Uri) -> Result<Json<Mapping>> {
    let q = query::<MapQuery>(&uri)?;
    lookup(&state, &q).await.map(Json)
}

/// The mapping `q` names; `NotFound` when there is none.
pub async fn lookup(state: &AppState, q: &MapQuery) -> Result<Mapping> {
    if q.kind.as_deref().is_some_and(|k| !KINDS.contains(&k)) {
        return Err(Error::BadRequest {
            code: "invalid_query",
            message: "kind is one of page, space, attachment, comment".to_owned(),
        });
    }
    sqlx::query_as(
        "SELECT m.target_id, m.source_kind AS kind, m.source_version, \
           CASE WHEN m.source_kind <> 'page' THEN NULL WHEN p.id IS NULL THEN 'purged' \
                WHEN p.deleted_at IS NOT NULL THEN 'trash' END AS deleted, \
           s.key, NOT s.shared AS handed_over \
         FROM omz.docs_import_map m \
         LEFT JOIN omz.docs_pages p ON m.source_kind = 'page' AND p.id = m.target_id \
         LEFT JOIN omz.docs_spaces s ON m.source_kind = 'space' AND s.id = m.target_id \
         WHERE m.source = $1 AND m.source_id = $2 AND ($3::text IS NULL OR m.source_kind = $3) \
         ORDER BY array_position($4::text[], m.source_kind) LIMIT 1",
    )
    .bind(&q.source)
    .bind(&q.source_id)
    .bind(&q.kind)
    .bind(&KINDS[..])
    .fetch_optional(state.db()?.pool())
    .await?
    .ok_or(Error::NotFound {
        what: "import mapping",
    })
}

#[derive(OpenApi)]
#[openapi(paths(import_map), components(schemas(Mapping)))]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/import/map", get(import_map))
        .with_state(state)
}
