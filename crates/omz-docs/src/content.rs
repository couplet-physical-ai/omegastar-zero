//! Server-side writers (REST, MCP, import, restore): each write is one transaction of the page's live room, so open
//! editors see it at once; derived content refreshes before the response. Content is validated against schema v1.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use omz_core::{AppState, Error, Result};
pub use omz_docmodel::MAX_TABLE_CELLS;
use omz_docmodel::{
    BlockChange, BlockOp, ChangeKind, Doc, FRAGMENT, OpError, SchemaError, SchemaErrorCode,
    apply_ops as apply_block_ops, check_tables, diff, from_html, from_markdown, validate, write_y,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;
use yrs::WriteTxn as _;
use yrs::sync::AwarenessUpdate;
use yrs::sync::awareness::AwarenessUpdateEntry;

use crate::caller::{Caller, Level};
use crate::db::acl;
use crate::derive;
use crate::error;
use crate::landed;
use crate::live::{self, author};
use crate::room::store::DocRoom;
use crate::room::{SERVER_ORIGIN, Written};
use tokio::time;

/// Largest content body (PUT content, ops).
pub const MAX_CONTENT_BYTES: usize = 16 << 20;
/// Most insert work (blocks a whole-page write inserts or moves × blocks on the page) it diffs.
pub const MAX_DIFF_WORK: usize = 100_000_000;
/// How long an agent writer stays in a page's presence after a write.
pub const AGENT_PRESENCE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Format {
    #[default]
    Json,
    Markdown,
    Html,
}

/// What a write did: the new `content_rev` (None until derived) and whether the update is stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Wrote {
    pub content_rev: Option<i64>,
    pub stored: bool,
}

impl Wrote {
    /// 200 when stored, 202 when the store is still running.
    pub fn status(self) -> StatusCode {
        if self.stored {
            StatusCode::OK
        } else {
            StatusCode::ACCEPTED
        }
    }
}

/// What an ops batch did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OpsWrote {
    pub content_rev: Option<i64>,
    pub applied: usize,
    pub block_ids: Vec<String>,
    pub stored: bool,
}

pub fn invalid_content(e: &SchemaError) -> Error {
    if e.code == SchemaErrorCode::TableTooLarge {
        return table_too_large("", e.block_id.as_deref().unwrap_or(&e.path), e.limit);
    }
    Error::Domain {
        status: StatusCode::BAD_REQUEST,
        code: "docs_invalid_content",
        message: format!(
            "content does not fit the document schema at {}: {}",
            e.path, e.message
        ),
        hint: "Fix the node at the path named (see the docs schema).",
    }
}

#[expect(
    clippy::wildcard_enum_match_arm,
    reason = "every other variant is handled the same way on purpose"
)]
fn op_failed(e: &OpError) -> Error {
    let conflict = |code| Error::Domain {
        status: StatusCode::CONFLICT,
        code,
        message: e.to_string(),
        hint: "Read the page again and rebuild the ops against it.",
    };
    match e {
        OpError::InvalidContent { .. } => Error::Domain {
            status: StatusCode::BAD_REQUEST,
            code: "docs_invalid_content",
            message: e.to_string(),
            hint: "Fix the node at the path named (see the docs schema).",
        },
        OpError::BlockNotEditable { .. } => conflict("docs_block_not_editable"),
        OpError::TableTooLarge {
            index,
            block_id,
            limit,
        } => table_too_large(&format!("op {index}: "), block_id, Some(*limit)),
        _ => conflict("docs_op_failed"),
    }
}

// A write that creates a table past MAX_TABLE_CELLS, or grows one already past it (shrinking one always passes).
fn table_too_large(prefix: &str, block: &str, limit: Option<usize>) -> Error {
    let limit = limit.unwrap_or(MAX_TABLE_CELLS);
    Error::Domain {
        status: StatusCode::UNPROCESSABLE_ENTITY,
        code: "docs_table_too_large",
        message: format!("{prefix}table {block} would hold more than {limit} cells"),
        hint: "Split the table into smaller tables.",
    }
}

/// Parses content in any accepted format into a validated document.
pub fn parse(format: Format, content: Value) -> Result<Doc> {
    match format {
        Format::Json => validate(content).map_err(|e| invalid_content(&e)),
        Format::Markdown => Ok(from_markdown(&text(content)?)),
        Format::Html => Ok(from_html(&text(content)?)),
    }
}

#[expect(clippy::needless_pass_by_value, reason = "ported verbatim from Folio")]
fn text(v: Value) -> Result<String> {
    v.as_str()
        .map(str::to_owned)
        .ok_or_else(|| Error::BadRequest {
            code: "docs_invalid_content",
            message: "content must be a string for markdown/html".into(),
        })
}

// Past MAX_DIFF_WORK the write is refused whole (413 docs_too_large, nothing written): content stays correct.
fn within_diff_bound(changes: &[BlockChange], old_blocks: usize) -> Result<()> {
    let placed = changes
        .iter()
        .filter(|c| matches!(c.change, ChangeKind::Added | ChangeKind::Moved))
        .count();
    if placed.saturating_mul(old_blocks) <= MAX_DIFF_WORK {
        return Ok(());
    }
    Err(Error::Domain {
        status: StatusCode::PAYLOAD_TOO_LARGE,
        code: "docs_too_large",
        message: format!(
            "this write places {placed} blocks into a page of {old_blocks} blocks: more than one write may diff"
        ),
        hint: "Nothing was written. Write this content to a new page, or change this page in smaller writes.",
    })
}

// The caller must edit the page now; its sockets are re-checked first so a lapsed right never sees the write.
async fn editor(st: &AppState, c: &Caller, id: Uuid) -> Result<()> {
    c.write()?;
    acl::page(st, c, id).await?.require(Level::Edit)?;
    live::recheck(st, Some(&[id])).await;
    Ok(())
}

/// Replaces the page's content with `doc` (untouched blocks keep their identity through `write_y`).
pub async fn write_doc(st: &AppState, c: &Caller, id: Uuid, doc: Doc) -> Result<Wrote> {
    editor(st, c, id).await?;
    let room = live::room(st, id)?;
    let current = derive::read_doc(&room).await?;
    check_tables(&doc, Some(&current)).map_err(|e| invalid_content(&e))?;
    within_diff_bound(&diff(&current, &doc), current.blocks().len())?;
    announce(&room, c);
    let ((), written) = room
        .transact_stored_blocking(SERVER_ORIGIN, author(c), move |txn| {
            let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
            write_y(txn, &frag, &doc);
        })
        .await?;
    landed(st, &room, c, written).await
}

/// Applies block ops in one room transaction (all or nothing).
pub async fn apply_ops(st: &AppState, c: &Caller, id: Uuid, ops: Vec<BlockOp>) -> Result<OpsWrote> {
    editor(st, c, id).await?;
    let room = live::room(st, id)?;
    let (applied, written) = room
        .transact_stored_blocking(SERVER_ORIGIN, author(c), move |txn| {
            let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
            apply_block_ops(txn, &frag, &ops).map_err(|e| op_failed(&e))
        })
        .await?;
    let applied = applied?;
    announce(&room, c);
    let wrote = landed(st, &room, c, written).await?;
    Ok(OpsWrote {
        content_rev: wrote.content_rev,
        applied: applied.applied,
        block_ids: applied.block_ids,
        stored: wrote.stored,
    })
}

async fn landed(st: &AppState, room: &Arc<DocRoom>, c: &Caller, w: Written) -> Result<Wrote> {
    let content_rev = landed::derived(st, room, author(c), w).await?;
    Ok(Wrote {
        content_rev,
        stored: w.stored,
    })
}

/// The page's `content_rev` as stored now.
pub async fn stored_rev(st: &AppState, page: Uuid) -> Result<i64> {
    let rev: Option<i64> =
        sqlx::query_scalar("SELECT content_rev FROM omz.docs_pages WHERE id = $1")
            .bind(page)
            .fetch_optional(st.db()?.pool())
            .await?;
    rev.ok_or_else(error::page_not_found)
}

// An agent writer shows in the page's presence for the write plus AGENT_PRESENCE.
fn announce(room: &Arc<DocRoom>, c: &Caller) {
    if !c.via_agent() {
        return;
    }
    let client = u64::try_from(Uuid::now_v7().as_u128() & u128::from(u32::MAX)).unwrap_or(1);
    let user = json!({"id": c.person_id(), "name": "Agent", "color": "#7c8a9e"});
    let state = json!({"user": user, "agent": {"id": c.person_id(), "name": "Agent"}}).to_string();
    publish(room, client, 1, &state);
    let room = Arc::clone(room);
    drop(tokio::spawn(async move {
        time::sleep(AGENT_PRESENCE).await;
        publish(&room, client, 2, "null");
    }));
}

fn publish(room: &DocRoom, client: u64, clock: u32, json: &str) {
    let client = yrs::ClientID::new(client);
    let entry = AwarenessUpdateEntry {
        clock,
        json: json.into(),
    };
    let update = AwarenessUpdate {
        clients: HashMap::from([(client, entry)]),
    };
    if let Err(e) = room.apply_awareness(SERVER_ORIGIN, update, &mut HashSet::new()) {
        tracing::debug!(error = %e, "agent presence update refused");
    }
}

#[cfg(test)]
mod tests {
    use omz_docmodel::{BlockChange, ChangeKind, OpError, SchemaError, SchemaErrorCode};
    use serde_json::json;

    use super::{
        Format, MAX_CONTENT_BYTES, MAX_DIFF_WORK, MAX_TABLE_CELLS, StatusCode, Wrote,
        invalid_content, op_failed, parse, within_diff_bound,
    };
    use omz_core::Error;

    fn status_code(e: &Error) -> (StatusCode, &'static str) {
        if let Error::Domain { status, code, .. } = e {
            return (*status, code);
        }
        if let Error::BadRequest { code, .. } = e {
            return (StatusCode::BAD_REQUEST, code);
        }
        (StatusCode::INTERNAL_SERVER_ERROR, "unexpected")
    }

    fn schema(code: SchemaErrorCode) -> SchemaError {
        SchemaError {
            code,
            path: "/content/0".into(),
            message: "bad".into(),
            limit: Some(7),
            block_id: Some("t1".into()),
        }
    }

    #[test]
    fn a_write_is_200_once_stored_and_202_before() {
        let stored = Wrote {
            content_rev: Some(1),
            stored: true,
        };
        let pending = Wrote {
            content_rev: None,
            stored: false,
        };
        assert_eq!(stored.status(), StatusCode::OK);
        assert_eq!(pending.status(), StatusCode::ACCEPTED);
        assert_eq!(MAX_CONTENT_BYTES, 16 * 1024 * 1024);
    }

    #[test]
    fn schema_errors_map_to_their_codes() {
        let other = invalid_content(&schema(SchemaErrorCode::UnknownNode));
        assert_eq!(
            status_code(&other),
            (StatusCode::BAD_REQUEST, "docs_invalid_content")
        );
        let table = invalid_content(&schema(SchemaErrorCode::TableTooLarge));
        assert_eq!(
            status_code(&table),
            (StatusCode::UNPROCESSABLE_ENTITY, "docs_table_too_large")
        );
        assert!(format!("{table:?}").contains("table t1 would hold more than 7 cells"));
    }

    #[test]
    fn op_errors_map_to_their_codes() {
        let invalid = OpError::InvalidContent {
            index: 0,
            error: schema(SchemaErrorCode::UnknownNode),
        };
        assert_eq!(
            status_code(&op_failed(&invalid)),
            (StatusCode::BAD_REQUEST, "docs_invalid_content")
        );
        let locked = OpError::BlockNotEditable {
            index: 1,
            block_id: "b".into(),
            reason: "newer node".into(),
        };
        assert_eq!(
            status_code(&op_failed(&locked)),
            (StatusCode::CONFLICT, "docs_block_not_editable")
        );
        let big = OpError::TableTooLarge {
            index: 2,
            block_id: "t".into(),
            limit: MAX_TABLE_CELLS,
        };
        let e = op_failed(&big);
        assert_eq!(
            status_code(&e),
            (StatusCode::UNPROCESSABLE_ENTITY, "docs_table_too_large")
        );
        assert!(format!("{e:?}").contains("op 2: table t would hold"));
        let missing = OpError::NotAllowed {
            index: 3,
            message: "no".into(),
        };
        assert_eq!(
            status_code(&op_failed(&missing)),
            (StatusCode::CONFLICT, "docs_op_failed")
        );
    }

    #[test]
    fn markdown_and_html_must_be_strings() {
        let md = parse(Format::Markdown, json!("# Title\n\nbody words")).unwrap();
        assert!(format!("{md:?}").contains("body words"));
        let html = parse(Format::Html, json!("<p>html words</p>")).unwrap();
        assert!(format!("{html:?}").contains("html words"));
        let refused = parse(Format::Markdown, json!(3)).unwrap_err();
        assert_eq!(
            status_code(&refused),
            (StatusCode::BAD_REQUEST, "docs_invalid_content")
        );
        assert!(parse(Format::Json, json!({"type": "nope"})).is_err());
    }

    #[test]
    fn the_diff_bound_counts_placed_blocks_times_old_blocks() {
        let placed = |kind: ChangeKind| BlockChange {
            change: kind,
            block_id: None,
            before_index: None,
            after_index: None,
            before: None,
            after: None,
        };
        let two = [placed(ChangeKind::Added), placed(ChangeKind::Moved)];
        assert!(within_diff_bound(&two, MAX_DIFF_WORK / 2).is_ok());
        let over = within_diff_bound(&two, MAX_DIFF_WORK / 2 + 1).unwrap_err();
        assert_eq!(
            status_code(&over),
            (StatusCode::PAYLOAD_TOO_LARGE, "docs_too_large")
        );
        let kept = [
            placed(ChangeKind::Removed),
            placed(ChangeKind::Changed),
            placed(ChangeKind::Removed),
        ];
        assert!(within_diff_bound(&kept, usize::MAX).is_ok());
    }
}
