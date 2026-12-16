//! Restoring a version's content through the same write path as `PUT content`: the head is snapshotted first
//! (kind `restore`, `restored_from` n), then version n is written while the room still holds that head.

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
use serde::Serialize;
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;

use super::snapshot::{Snap, locked, take_in};
use crate::caller::Caller;
use crate::content::{self, REPLACED};
use crate::convert::off_runtime;
use crate::diff::stored_doc;
use crate::events;
use crate::landed;
use crate::live;
use crate::revs;

/// The audit action of a restore, written with the write's own row once it is stored.
pub const RESTORED: &str = "docs.page_version_restored";

/// What a restore did. A restore that changes nothing (the head already holds version n) is a 200 no-op with no
/// snapshot, no write and no audit row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct Restored {
    /// The page's `content_rev` after the restore.
    /// Null while the write is not stored yet (202), or when its derive missed its wait (it still lands)
    pub content_rev: Option<i64>,
    /// The `restore` snapshot of the head taken before restoring; n for a no-op
    pub version: i32,
    /// false: applied and live but not stored yet (202); it is stored shortly, do not resend
    pub stored: bool,
}

#[utoipa::path(post, path = "/api/v1/docs/pages/{id}/versions/{n}/restore", operation_id = "docs.revision_restore",
    tag = "docs", summary = "Restore a saved version's content onto the page",
    description = "Restores version n's content only (never the title, parent, position or access). The current \
content is saved first as a restore version that records restored_from = n, then version n is written through the \
same path as a content write: open editors see it at once and derived content refreshes before the answer. A head \
that already holds version n is a 200 no-op. 202 with stored false when the write is applied but not stored yet (do \
not resend). Needs edit on the page; writes audit rows. Errors: 403 without docs:write or edit, 404 for a page you \
cannot view or a version it does not have, 409 docs_stale_rev when the page changed meanwhile (retry), 503 db_busy \
(retry).",
    params(("id" = Uuid, Path, description = "Page id"), ("n" = i32, Path, description = "Version number")),
    responses((status = 200, body = Restored), (status = 202, body = Restored)))]
pub(super) async fn version_restore(
    State(state): State<AppState>,
    caller: Caller,
    Path((id, n)): Path<(Uuid, i32)>,
) -> Result<(StatusCode, Json<Restored>)> {
    let restored = restore(&state, &caller, id, n).await?;
    let status = content::Wrote {
        content_rev: restored.content_rev,
        stored: restored.stored,
    }
    .status();
    Ok((status, Json(restored)))
}

/// Restores version `n` of `page` as `caller` (edit). The snapshot is withdrawn when the write is refused.
pub async fn restore(state: &AppState, caller: &Caller, page: Uuid, n: i32) -> Result<Restored> {
    content::editor(state, caller, page).await?;
    landed::admit(page)?;
    let target = version_content(state, page, n).await?;
    let room = live::room(state, page)?;
    let at = revs::settle(state, &room).await?;
    let (at, doc, changed) = off_runtime(move || {
        let doc = stored_doc(target);
        let changed = content::changes(&at.doc, &doc)?.len();
        Ok::<_, Error>((at, doc, changed))
    })
    .await??;
    if changed == 0 {
        return Ok(Restored {
            content_rev: Some(at.rev),
            version: n,
            stored: true,
        });
    }
    let (version, space) = snapshot(state, caller, page, n).await?;
    let audits = vec![
        (REPLACED, json!({"blocks": changed, "overwrite": false})),
        (RESTORED, json!({"from": n, "version": version})),
    ];
    match content::replace(state, caller, &room, (doc, Some(at.sv)), audits).await {
        Ok(wrote) => {
            events::publish_page(state, page, space, "version");
            Ok(Restored {
                content_rev: wrote.content_rev,
                version,
                stored: wrote.stored,
            })
        }
        Err(e) => {
            withdraw(state, page, version).await;
            Err(e)
        }
    }
}

async fn version_content(state: &AppState, page: Uuid, n: i32) -> Result<Value> {
    let json: Option<Value> = sqlx::query_scalar(
        "SELECT content_json FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2",
    )
    .bind(page)
    .bind(n)
    .fetch_optional(state.db()?.pool())
    .await?;
    json.ok_or(Error::NotFound { what: "version" })
}

async fn snapshot(state: &AppState, caller: &Caller, page: Uuid, n: i32) -> Result<(i32, Uuid)> {
    let (mut tx, space) = locked(state, caller, page).await?;
    let snap = Snap {
        kind: "restore",
        label: None,
        restored_from: Some(n),
    };
    let version = take_in(&mut tx, caller, page, &snap).await?;
    tx.commit().await?;
    Ok((version.number, space))
}

// A refused restore leaves no snapshot behind; its number is never handed out again (the counter keeps it).
async fn withdraw(state: &AppState, page: Uuid, number: i32) {
    let gone = async {
        sqlx::query(
            "DELETE FROM omz.docs_page_versions WHERE page_id = $1 AND number = $2 AND kind = 'restore'",
        )
        .bind(page)
        .bind(number)
        .execute(state.db()?.pool())
        .await?;
        Ok::<_, Error>(())
    };
    if let Err(e) = gone.await {
        tracing::warn!(%page, number, error = %e, "a refused restore's snapshot stays");
    }
}
