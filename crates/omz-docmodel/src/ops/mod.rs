// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Block ops by blockId (REST `POST /pages/{id}/ops`, MCP `edit_doc_page`). A batch runs on an in-memory copy and
//! is written with `write_y` only if every op succeeds: all or nothing.
mod guard;
mod holders;
mod replace_text;
mod tree;

use crate::model::{Doc, Node, SchemaError, SchemaErrorCode};
use crate::validate::{MAX_DEPTH, MAX_NODES, MAX_TABLE_CELLS, MAX_TEXT};
use crate::yjs::{read_full, write_y_replacing};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use yrs::{TransactionMut, XmlFragmentRef};

/// One targeted edit, e.g. `{"op": "insert_after", "block_id": "…", "blocks": [...]}`. Ops that add content take
/// exactly one of `blocks` (`ProseMirror` JSON, validated strictly) or `markdown`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum BlockOp {
    Append {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blocks: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        markdown: Option<String>,
    },
    InsertAfter {
        block_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blocks: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        markdown: Option<String>,
    },
    InsertBefore {
        block_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blocks: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        markdown: Option<String>,
    },
    Replace {
        block_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        blocks: Option<Vec<Value>>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        markdown: Option<String>,
    },
    Delete {
        block_id: String,
    },
    SetAttrs {
        block_id: String,
        attrs: Map<String, Value>,
    },
    /// Replaces the first occurrence of `find` in the block's text (a nested textblock's for containers).
    ReplaceText {
        block_id: String,
        find: String,
        replace: String,
    },
}

/// What a successful batch did.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Applied {
    /// Number of ops applied (all of them).
    pub applied: usize,
    /// Ids of the inserted top-level blocks of every op, in order.
    pub block_ids: Vec<String>,
}

/// Why a batch was refused (nothing was written). `index` is the failing op.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "code", rename_all = "snake_case")]
#[derive(thiserror::Error)]
pub enum OpError {
    #[error("op {index}: no block with id `{block_id}`")]
    BlockNotFound {
        index: usize,
        block_id: String,
        nearest: Vec<String>,
    },
    #[error("op {index}: invalid content: {error}")]
    InvalidContent { index: usize, error: SchemaError },
    #[error("op {index}: {message}")]
    NotAllowed { index: usize, message: String },
    #[error("op {index}: `{find}` does not occur in block `{block_id}`")]
    TextNotFound {
        index: usize,
        block_id: String,
        find: String,
    },
    /// The block holds content this server cannot read (e.g. a newer node type, a link card without a URL).
    #[error("op {index}: block `{block_id}` cannot be edited here: {reason}")]
    BlockNotEditable {
        index: usize,
        block_id: String,
        reason: String,
    },
    /// The batch would drop (other than by `delete`), retype or move a block holding content this server cannot
    /// read; only a `delete` of the block or an ancestor removes that content.
    #[error("op {index}: block `{block_id}` holds content this server cannot read; {reason}")]
    UnreadContent {
        index: usize,
        block_id: String,
        reason: String,
    },
    /// A `delete` of a block holding more than `limit` levels (`MAX_YJS_DELETE_DEPTH`), which yrs cannot delete.
    #[error(
        "op {index}: block `{block_id}` holds content nested more than {limit} levels deep, which the server cannot delete"
    )]
    TooDeep {
        index: usize,
        block_id: String,
        limit: usize,
    },
    /// The op makes a table hold more than `limit` cells (`MAX_TABLE_CELLS`) and more than the largest table with its
    /// block id before the batch (a new table or a fresh id: 0). Display is the sentence docs-app shows.
    #[error("Tables can have up to 20,000 cells, so nothing was changed.")]
    TableTooLarge {
        index: usize,
        block_id: String,
        limit: usize,
    },
}

impl OpError {
    pub fn index(&self) -> usize {
        match self {
            OpError::BlockNotFound { index, .. }
            | OpError::InvalidContent { index, .. }
            | OpError::NotAllowed { index, .. }
            | OpError::TextNotFound { index, .. }
            | OpError::BlockNotEditable { index, .. }
            | OpError::UnreadContent { index, .. }
            | OpError::TooDeep { index, .. }
            | OpError::TableTooLarge { index, .. } => *index,
        }
    }

    /// A one-line way out, for REST/MCP error hints.
    pub fn hint(&self) -> String {
        match self {
            OpError::BlockNotFound { nearest, .. } if !nearest.is_empty() => {
                format!("read the page with block ids and retry; existing ids that look close: {}", nearest.join(", "))
            }
            OpError::BlockNotFound { .. } => {
                "read the page with block ids (they appear as <!-- b:ID -->) and retry".into()
            }
            OpError::InvalidContent { error, .. } => format!("fix the content at {}", error.path),
            OpError::NotAllowed { message, .. } => message.clone(),
            OpError::TextNotFound { .. } => "read the block's current text and retry with an exact substring".into(),
            OpError::BlockNotEditable { .. } => {
                "edit it in the editor, replace the whole block (what cannot be read stays) or delete it by id".into()
            }
            OpError::UnreadContent { .. } => "delete it by id or leave it in place".into(),
            OpError::TooDeep { .. } => "delete it in the editor, or delete the blocks inside it first".into(),
            OpError::TableTooLarge { limit, .. } => format!("split the table into tables of at most {limit} cells"),
        }
    }
}

/// Applies `ops` in order to the page fragment, all or nothing.
pub fn apply_ops(
    txn: &mut TransactionMut<'_>,
    frag: &XmlFragmentRef,
    ops: &[BlockOp],
) -> Result<Applied, OpError> {
    let read = read_full(&*txn, frag);
    guard::check(&read, ops)?;
    let held = super::yjs::held_ids(&*txn, frag);
    let (next, applied) = apply_holding(&read.doc, &read.aliases, &held, ops)?;
    if next == read.doc {
        return Ok(applied);
    }
    let deleted = deleted_ids(ops, &read.aliases);
    if let Some(id) = super::yjs::too_deep_to_delete(&*txn, frag, &deleted) {
        return Err(too_deep(ops, &read.aliases, id));
    }
    let keeps = |holders: &HashSet<String>| holders::keeps(&read, &next, holders, ops);
    let veto: Option<Veto<'_>> = ops
        .iter()
        .any(|op| matches!(op, BlockOp::Replace { .. }))
        .then_some(&keeps);
    holders::inline(&*txn, frag, (&read, &next), ops)?;
    write_y_replacing(txn, frag, &next, (&deleted, held), veto)?;
    Ok(applied)
}

/// Refuses the write once the holders of the page (read ids) are known.
type Veto<'a> = &'a dyn Fn(&HashSet<String>) -> Result<(), OpError>;

/// The blocks `delete` ops target: removed with everything inside, content the server cannot read included.
fn deleted_ids(ops: &[BlockOp], aliases: &HashMap<String, String>) -> HashSet<String> {
    ops.iter()
        .filter_map(|op| match op {
            BlockOp::Delete { block_id } => Some(aliases.get(block_id).unwrap_or(block_id).clone()),
            BlockOp::Append { .. }
            | BlockOp::InsertAfter { .. }
            | BlockOp::InsertBefore { .. }
            | BlockOp::Replace { .. }
            | BlockOp::SetAttrs { .. }
            | BlockOp::ReplaceText { .. } => None,
        })
        .collect()
}

/// The `delete` of the read id `block_id`, refused: the block holds more levels than yrs can delete.
fn too_deep(ops: &[BlockOp], aliases: &HashMap<String, String>, block_id: String) -> OpError {
    let hits = |op: &BlockOp| matches!(op, BlockOp::Delete { block_id: b } if aliases.get(b).unwrap_or(b) == &block_id);
    let index = ops.iter().position(hits).unwrap_or(0);
    OpError::TooDeep {
        index,
        block_id,
        limit: super::yjs::MAX_YJS_DELETE_DEPTH,
    }
}

/// The pure part of `apply_ops`: the document after `ops` (aliases map derived ids to the ids blocks read).
#[expect(
    clippy::implicit_hasher,
    reason = "the op appliers below share one std HashMap of aliases"
)]
pub fn apply_to_doc(
    doc: &Doc,
    aliases: &HashMap<String, String>,
    ops: &[BlockOp],
) -> Result<(Doc, Applied), OpError> {
    apply_holding(doc, aliases, &HashSet::new(), ops)
}

/// `apply_to_doc` where inserted blocks also avoid `held`, the ids unread elements of the page store.
fn apply_holding(
    doc: &Doc,
    aliases: &HashMap<String, String>,
    held: &HashSet<String>,
    ops: &[BlockOp],
) -> Result<(Doc, Applied), OpError> {
    let mut root: Node = doc.root().clone();
    let mut applied = Applied::default();
    for (index, op) in ops.iter().enumerate() {
        let ids = tree::apply(&mut root, (aliases, held), op, index)?;
        within_limits(&root, index)?;
        within_table_cap(&root, doc.root(), index)?;
        applied.block_ids.extend(ids);
        applied.applied += 1;
    }
    Ok((super::repair::repair(root), applied))
}

/// The page stays within `validate`'s limits and the Yjs reader's depth (blocks above `MAX_DEPTH` but its filler):
/// markdown content is not validated strictly and an insert nests it, so check the result before repair.
fn within_limits(root: &Node, index: usize) -> Result<(), OpError> {
    let (mut nodes, mut text, mut deep) = (0usize, 0usize, 0usize);
    let mut stack = vec![(root, 1usize)];
    while let Some((n, depth)) = stack.pop() {
        nodes += 1;
        text += n.text.as_ref().map_or(0, String::len);
        deep = deep.max(if depth == MAX_DEPTH && !fits_last_level(n) {
            depth + 1
        } else {
            depth
        });
        stack.extend(n.content.iter().map(|c| (c, depth + 1)));
    }
    if deep > MAX_DEPTH {
        let message = format!(
            "the page would nest blocks {deep} levels deep (at most {MAX_DEPTH}): insert it higher up"
        );
        let error = SchemaError::new(SchemaErrorCode::TooDeep, &format!("/ops/{index}"), message);
        return Err(OpError::InvalidContent { index, error });
    }
    if nodes <= MAX_NODES && text <= MAX_TEXT {
        return Ok(());
    }
    let message = format!(
        "the page would hold {nodes} nodes and {text} bytes of text (at most {MAX_NODES} and {MAX_TEXT})"
    );
    let error = SchemaError::new(SchemaErrorCode::TooLarge, &format!("/ops/{index}"), message);
    Err(OpError::InvalidContent { index, error })
}

/// No op makes a table hold more than `MAX_TABLE_CELLS` and more than the largest table with its id before the ops.
fn within_table_cap(root: &Node, before: &Node, index: usize) -> Result<(), OpError> {
    let Some(g) = super::text::grown_table(root, Some(before)) else {
        return Ok(());
    };
    Err(OpError::TableTooLarge {
        index,
        block_id: g.block_id.unwrap_or_default(),
        limit: MAX_TABLE_CELLS,
    })
}

/// What may sit at `MAX_DEPTH`: text, an inline node, or the empty paragraph repair fills in (the reader reads no
/// other block there, so it would come back as unread content).
fn fits_last_level(n: &Node) -> bool {
    let inline = super::schema::schema()
        .node(&n.kind)
        .is_some_and(|(_, s)| s.inline);
    n.is_text() || inline || (n.kind == "paragraph" && n.content.is_empty())
}
