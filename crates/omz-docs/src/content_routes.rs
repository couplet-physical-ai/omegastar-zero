//! `PUT /pages/{id}/content`, `POST /pages/{id}/ops` and `GET /pages/{id}/state`: the REST face of the server-side
//! writers in [`crate::content`] and of the page's live room.

use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use omz_core::{AppState, Error, Result};
use serde::{Deserialize, Serialize};
use utoipa::{OpenApi, ToSchema};
use uuid::Uuid;
use yrs::updates::decoder::Decode as _;
use yrs::{ReadTxn as _, StateVector, Transact as _};

use crate::caller::Caller;
use crate::content::{self, ContentIn, ContentOut, Format, OpsIn, OpsWrote};
use crate::db::acl;
use crate::limits::MAX_BODY_BYTES;
use crate::live;
use crate::room::FLUSH_WAIT;

#[cfg(test)]
mod pg_tests;

#[derive(Debug, Default, Deserialize)]
pub struct StateQuery {
    pub sv: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct StateOut {
    /// Base64 (standard) lib0 v1 update with what you lack
    pub update: String,
}

#[derive(OpenApi)]
#[openapi(
    paths(content_put, ops_post, state_get),
    components(schemas(ContentIn, ContentOut, Format, OpsIn, OpsWrote, StateOut))
)]
pub(crate) struct Operations;

pub(crate) fn routes(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/docs/pages/{id}/content", put(content_put))
        .route("/api/v1/docs/pages/{id}/ops", post(ops_post))
        .route("/api/v1/docs/pages/{id}/state", get(state_get))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

#[utoipa::path(put, path = "/api/v1/docs/pages/{id}/content", operation_id = "docs.page_content_put", tag = "docs",
    summary = "Replace a page's whole content (JSON, Markdown or HTML)",
    description = "Replaces the page's content with content in format json (ProseMirror JSON, default), markdown or \
html (a string). Send base_rev, the content_rev you read: 409 docs_stale_rev when the page moved since (re-read and \
retry). A page that already has content needs base_rev or overwrite: true (a deliberate blind replace), else 400 \
docs_base_rev_required; a blank page takes neither. Markdown and HTML land onto the current blocks, so blocks you did \
not change keep their ids, comments and history. The head is saved as a version first (labelled version_label when \
given). Open editors see the write at once; derived content refreshes before the answer. For a local change on a page \
people are editing, send block ops instead. Answers content_rev, version, changed_blocks and stored: 200 once stored, \
202 with stored false when applied but not stored yet (do not resend). Nothing changed writes nothing. Body up to 8 \
MiB. Needs edit on the page; writes audit rows. Errors: 400 docs_invalid_content, 400 docs_base_rev_required, 403 \
without docs:write or edit, 404 for a page you cannot view, 409 docs_stale_rev, 413 docs_too_large, 422 \
docs_table_too_large, 503 db_busy (retry).",
    params(("id" = Uuid, Path, description = "Page id")), request_body = ContentIn,
    responses((status = 200, body = ContentOut), (status = 202, body = ContentOut)))]
async fn content_put(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(body): Json<ContentIn>,
) -> Result<(StatusCode, Json<ContentOut>)> {
    let out = content::put_content(&state, &caller, id, body).await?;
    Ok((out.status(), Json(out)))
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/ops", operation_id = "docs.page_ops", tag = "docs",
    summary = "Edit a page block by block (insert, replace, delete, move)",
    description = "Applies block ops in one transaction, all or none. Each op names the blocks it touches by block \
id (the attrs.blockId of a top-level node, or the <!-- b:ID --> markers of the Markdown read), so edits others make \
elsewhere on the page never conflict: insert after or before a block, replace, delete or move one. base_rev is \
optional: when sent, 409 docs_stale_rev if the page moved past it. Open editors see the ops at once; derived content \
refreshes before the answer. Answers content_rev, applied (ops applied), block_ids (inserted top-level blocks, in \
order) and stored: 200 once stored, 202 with stored false when applied but not stored yet (do not resend). Body up to \
8 MiB. Needs edit on the page; writes an audit row. Errors: 400 docs_invalid_content, 403 without docs:write or edit, \
404 for a page you cannot view, 409 docs_op_failed (a block id that is not on the page), 409 \
docs_block_not_editable, 409 docs_stale_rev, 422 docs_table_too_large, 503 db_busy (retry).",
    params(("id" = Uuid, Path, description = "Page id")), request_body = OpsIn,
    responses((status = 200, body = OpsWrote), (status = 202, body = OpsWrote)))]
async fn ops_post(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Json(body): Json<OpsIn>,
) -> Result<(StatusCode, Json<OpsWrote>)> {
    let out = content::apply_ops(&state, &caller, id, body).await?;
    Ok((out.status(), Json(out)))
}

#[utoipa::path(get, path = "/api/v1/docs/pages/{id}/state", operation_id = "docs.page_state", tag = "docs",
    summary = "Read what a Yjs client lacks of a page's live document",
    description = "The page's live Yjs document as one base64 lib0 v1 update holding what a client with state \
vector sv (base64, lib0 v1) lacks; without sv, the whole document. Everything applied to the room is stored first. \
For clients that sync without the live socket. Needs view on the page. Writes nothing. Errors: 400 docs_bad_state_vector, \
403 without docs:read, 404 for a page you cannot view, 503 room_store_slow when the room's edits are not stored within \
10 seconds (retry).",
    params(("id" = Uuid, Path, description = "Page id"),
        ("sv" = Option<String>, Query, description = "Base64 (standard) lib0 v1 state vector of what you have; omit for the whole document")),
    responses((status = 200, body = StateOut)))]
async fn state_get(
    State(state): State<AppState>,
    caller: Caller,
    Path(id): Path<Uuid>,
    Query(query): Query<StateQuery>,
) -> Result<Json<StateOut>> {
    caller.read()?;
    page_state(&state, &caller, id, query.sv.as_deref())
        .await
        .map(Json)
}

/// What a holder of state vector `sv` lacks of the page's live document (view).
pub async fn page_state(
    state: &AppState,
    caller: &Caller,
    id: Uuid,
    sv: Option<&str>,
) -> Result<StateOut> {
    acl::page(state, caller, id).await?;
    let sv = sv.map_or_else(|| Ok(StateVector::default()), state_vector)?;
    let room = live::room(state, id)?;
    room.wait_flushed(FLUSH_WAIT).await?;
    let update = room
        .read_blocking(move |_, g| g.doc().transact().encode_state_as_update_v1(&sv))
        .await?;
    Ok(StateOut {
        update: STANDARD.encode(update),
    })
}

fn state_vector(raw: &str) -> Result<StateVector> {
    let bad = |message: String| Error::BadRequest {
        code: "docs_bad_state_vector",
        message,
    };
    let bytes = STANDARD
        .decode(raw)
        .map_err(|e| bad(format!("sv must be standard base64: {e}")))?;
    StateVector::decode_v1(&bytes)
        .map_err(|e| bad(format!("sv is not a lib0 v1 state vector: {e}")))
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use omz_core::Error;
    use yrs::updates::encoder::Encode as _;
    use yrs::{ReadTxn as _, Text as _, Transact as _};

    use super::state_vector;

    #[test]
    fn a_state_vector_is_standard_base64_of_lib0_v1() {
        let doc = yrs::Doc::new();
        let text = doc.get_or_insert_text("t");
        text.insert(&mut doc.transact_mut(), 0, "hi");
        let sv = doc.transact().state_vector();
        let raw = STANDARD.encode(sv.encode_v1());
        assert_eq!(state_vector(&raw).unwrap(), sv);
        for bad in ["***", &STANDARD.encode([0xff_u8, 0xff, 0xff])] {
            let refused = state_vector(bad).unwrap_err();
            assert!(
                matches!(
                    refused,
                    Error::BadRequest {
                        code: "docs_bad_state_vector",
                        ..
                    }
                ),
                "{bad}"
            );
        }
    }
}
