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
    apply_ops as apply_block_ops, check_tables, diff, from_html, from_html_onto, from_markdown,
    from_markdown_onto, validate, write_y,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;
use uuid::Uuid;
use yrs::sync::AwarenessUpdate;
use yrs::sync::awareness::AwarenessUpdateEntry;
use yrs::{StateVector, WriteTxn as _};

use crate::caller::{Caller, Level};
use crate::convert::off_runtime;
use crate::db::acl;
use crate::derive;
use crate::error;
use crate::landed;
use crate::live::{self, author};
use crate::revs::{self, Base};
use crate::room::store::DocRoom;
use crate::room::{SERVER_ORIGIN, Settled, Written};
use crate::versions;
use tokio::time;

/// Largest content body (PUT content, ops).
pub const MAX_CONTENT_BYTES: usize = 16 << 20;
/// Most insert work (blocks a whole-page write inserts or moves × blocks on the page) it diffs.
pub const MAX_DIFF_WORK: usize = 100_000_000;
/// How long an agent writer stays in a page's presence after a write.
pub const AGENT_PRESENCE: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct OpsWrote {
    /// null while the write is not stored yet (202), or when its derive did not finish in time (it still lands)
    pub content_rev: Option<i64>,
    pub applied: usize,
    /// Ids of the inserted top-level blocks, in order
    pub block_ids: Vec<String>,
    /// false: applied and live but not stored yet (202); it is stored shortly, do not resend
    pub stored: bool,
}

impl OpsWrote {
    /// 200 when stored, 202 when the store is still running.
    pub fn status(&self) -> StatusCode {
        Wrote {
            content_rev: self.content_rev,
            stored: self.stored,
        }
        .status()
    }
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ContentIn {
    /// json (default), markdown or html
    #[serde(default)]
    pub format: Format,
    /// `ProseMirror` doc JSON (format json) or a markdown or HTML string
    #[schema(value_type = Object)]
    pub content: Value,
    /// The `content_rev` you read; required on a page with content unless `overwrite` (409 `docs_stale_rev` if moved)
    pub base_rev: Option<i64>,
    /// A deliberate blind replace in place of `base_rev`
    #[serde(default)]
    pub overwrite: bool,
    /// Label for the snapshot taken before the write
    pub version_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ContentOut {
    /// null while the write is not stored yet (202), or when its derive did not finish in time (it still lands)
    pub content_rev: Option<i64>,
    /// The snapshot taken before the write, if any
    pub version: Option<i32>,
    pub changed_blocks: usize,
    /// false: applied and live but not stored yet (202); it is stored shortly, do not resend
    pub stored: bool,
}

impl ContentOut {
    /// 200 when stored, 202 when the store is still running.
    pub fn status(&self) -> StatusCode {
        Wrote {
            content_rev: self.content_rev,
            stored: self.stored,
        }
        .status()
    }
}

#[derive(Debug, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct OpsIn {
    /// Block ops, applied all or none
    #[schema(value_type = Vec<Object>)]
    pub ops: Vec<BlockOp>,
    /// Checked only when sent: 409 `docs_stale_rev` when the page moved past it
    pub base_rev: Option<i64>,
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

/// The caller must edit the page now; its sockets are re-checked first so a lapsed right never sees the write.
pub async fn editor(st: &AppState, c: &Caller, id: Uuid) -> Result<()> {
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
    ruled(&current, &doc)?;
    replace(st, c, &room, (doc, None), Vec::new()).await
}

/// The seam behind `PUT /api/v1/docs/pages/{id}/content`: a minimal-diff full replace, the head snapshotted first.
/// Nothing changed (`changed_blocks` 0) writes, snapshots and audits nothing.
pub async fn put_content(st: &AppState, c: &Caller, id: Uuid, b: ContentIn) -> Result<ContentOut> {
    editor(st, c, id).await?;
    landed::admit(id)?;
    let room = live::room(st, id)?;
    let at = revs::settle(st, &room).await?;
    let (at, doc, changed_blocks) = off_runtime(move || {
        let doc = parse_onto(b.format, b.content, &at.doc)?;
        let changed = ruled(&at.doc, &doc)?;
        Ok::<_, Error>((at, doc, changed))
    })
    .await??;
    let base = if b.overwrite {
        Base::Overwrite
    } else {
        Base::Read(b.base_rev)
    };
    let expect = revs::expect_put(&at, base)?;
    if changed_blocks == 0 {
        return Ok(ContentOut {
            content_rev: Some(at.rev),
            version: None,
            changed_blocks,
            stored: true,
        });
    }
    let label = b.version_label.as_deref();
    let version = if revs::is_blank(&at.doc) && label.is_none() {
        None
    } else {
        versions::before_write(st, c, id, label).await?
    };
    let counts = json!({"blocks": changed_blocks, "overwrite": b.overwrite});
    let audits = vec![(REPLACED, counts)];
    let wrote = replace(st, c, &room, (doc, expect), audits).await?;
    Ok(ContentOut {
        content_rev: wrote.content_rev,
        version,
        changed_blocks,
        stored: wrote.stored,
    })
}

/// The audit action of a whole-page write.
pub const REPLACED: &str = "docs.page_content_replaced";

/// The table rule, then the blocks `doc` changes from `current`.
pub fn changes(current: &Doc, doc: &Doc) -> Result<Vec<BlockChange>> {
    check_tables(doc, Some(current)).map_err(|e| invalid_content(&e))?;
    Ok(diff(current, doc))
}

// The table rule, the diff and its bound: how many blocks `doc` changes.
fn ruled(current: &Doc, doc: &Doc) -> Result<usize> {
    let changes = changes(current, doc)?;
    within_diff_bound(&changes, current.blocks().len())?;
    Ok(changes.len())
}

/// A whole-page write's target: markdown and HTML land onto the current document, so blocks they did not touch
/// stay as stored; JSON keeps untouched blocks through `write_y`.
pub fn parse_onto(format: Format, content: Value, current: &Doc) -> Result<Doc> {
    match format {
        Format::Markdown => Ok(from_markdown_onto(current, &text(content)?)),
        Format::Html => Ok(from_html_onto(current, &text(content)?)),
        Format::Json => parse(format, content),
    }
}

/// Writes `doc` while the room is still at `expect` (None: a blind replace), then derives; each audit row is written
/// once the write is stored.
pub async fn replace(
    st: &AppState,
    c: &Caller,
    room: &Arc<DocRoom>,
    (doc, expect): (Doc, Option<StateVector>),
    audits: Vec<(&'static str, Value)>,
) -> Result<Wrote> {
    announce(room, c);
    let ((), written) = revs::transact_if(room, author(c), expect, move |txn| {
        let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
        write_y(txn, &frag, &doc);
    })
    .await?;
    record(st, c, room, written, audits).await;
    landed(st, room, c, written).await
}

/// The seam behind `POST /api/v1/docs/pages/{id}/ops`: block ops in one room transaction, all or none.
pub async fn apply_ops(st: &AppState, c: &Caller, id: Uuid, b: OpsIn) -> Result<OpsWrote> {
    editor(st, c, id).await?;
    landed::admit(id)?;
    let room = live::room(st, id)?;
    let expect = match b.base_rev {
        Some(base) => Some(revs::expect_ops(&revs::settle(st, &room).await?, base)?),
        None => None,
    };
    let ops = b.ops;
    let (applied, written) = revs::transact_if(&room, author(c), expect, move |txn| {
        let frag = txn.get_or_insert_xml_fragment(FRAGMENT);
        apply_block_ops(txn, &frag, &ops).map_err(|e| op_failed(&e))
    })
    .await?;
    let applied = applied?;
    announce(&room, c);
    let counts = json!({"ops": applied.applied, "inserted": applied.block_ids.len()});
    record(
        st,
        c,
        &room,
        written,
        vec![("docs.page_ops_applied", counts)],
    )
    .await;
    let wrote = landed(st, &room, c, written).await?;
    Ok(OpsWrote {
        content_rev: wrote.content_rev,
        applied: applied.applied,
        block_ids: applied.block_ids,
        stored: wrote.stored,
    })
}

// Audit rows of a write stored now are written now; a 202 write's once its store lands.
async fn record(
    st: &AppState,
    c: &Caller,
    room: &Arc<DocRoom>,
    w: Written,
    audits: Vec<(&'static str, Value)>,
) {
    if audits.is_empty() {
        return;
    }
    if w.stored {
        for (action, counts) in audits {
            landed::audit(st, c, room.id, action, counts).await;
        }
        return;
    }
    let Some(ticket) = w.ticket else { return };
    let (st, c, room) = (st.clone(), c.clone(), Arc::clone(room));
    drop(tokio::spawn(async move {
        if room.settled(ticket).await != Settled::Stored {
            return;
        }
        for (action, counts) in audits {
            landed::audit(&st, &c, room.id, action, counts).await;
        }
    }));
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
