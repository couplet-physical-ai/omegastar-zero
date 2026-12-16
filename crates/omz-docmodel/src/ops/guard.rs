//! Refuses ops that would rewrite content the read could not represent (`yjs::Damage`), so nothing the agent
//! cannot see is dropped silently. Replacing a whole damaged block (that content stays) or deleting it is allowed.
use super::{BlockOp, OpError};
use crate::model::Node;
use crate::yjs::PageRead;
use std::collections::BTreeMap;

pub(super) fn check(read: &PageRead, ops: &[BlockOp]) -> Result<(), OpError> {
    if read.damage.is_empty() {
        return Ok(());
    }
    let mut lossy = read.damage.lossy.clone();
    for (index, op) in ops.iter().enumerate() {
        let Some(id) = target(op) else { continue };
        if let Some(u) = read.damage.unknown_with_id(id) {
            return Err(not_editable(
                index,
                id,
                &format!("a `{}` block from a newer editor version", u.tag),
            ));
        }
        let resolved = read.aliases.get(id).map_or(id, String::as_str);
        if let Some(reason) = read
            .damage
            .unreadable
            .get(resolved)
            .or_else(|| read.damage.unreadable.get(id))
        {
            return Err(not_editable(index, id, reason));
        }
        let block = read
            .doc
            .root()
            .content
            .iter()
            .find_map(|b| find(b, resolved));
        match op {
            BlockOp::ReplaceText { .. } => {
                if let Some(reason) = block.and_then(|b| first_lossy(b, &lossy)) {
                    return Err(not_editable(index, id, &reason));
                }
            }
            BlockOp::Delete { .. } => forget(block, &mut lossy),
            BlockOp::Append { .. }
            | BlockOp::InsertAfter { .. }
            | BlockOp::InsertBefore { .. }
            | BlockOp::Replace { .. }
            | BlockOp::SetAttrs { .. } => {}
        }
    }
    Ok(())
}

fn target(op: &BlockOp) -> Option<&str> {
    match op {
        BlockOp::Append { .. } => None,
        BlockOp::InsertAfter { block_id, .. }
        | BlockOp::InsertBefore { block_id, .. }
        | BlockOp::Replace { block_id, .. }
        | BlockOp::Delete { block_id }
        | BlockOp::SetAttrs { block_id, .. }
        | BlockOp::ReplaceText { block_id, .. } => Some(block_id),
    }
}

fn not_editable(index: usize, id: &str, reason: &str) -> OpError {
    OpError::BlockNotEditable {
        index,
        block_id: id.to_string(),
        reason: reason.to_string(),
    }
}

fn find<'a>(node: &'a Node, id: &str) -> Option<&'a Node> {
    if node.block_id() == Some(id) {
        return Some(node);
    }
    node.content.iter().find_map(|c| find(c, id))
}

/// The reason recorded for `node` or any block inside it.
fn first_lossy(node: &Node, lossy: &BTreeMap<String, String>) -> Option<String> {
    let own = node.block_id().and_then(|id| lossy.get(id)).cloned();
    own.or_else(|| node.content.iter().find_map(|c| first_lossy(c, lossy)))
}

fn forget(node: Option<&Node>, lossy: &mut BTreeMap<String, String>) {
    let Some(node) = node else { return };
    if let Some(id) = node.block_id() {
        lossy.remove(id);
    }
    for c in &node.content {
        forget(Some(c), lossy);
    }
}
