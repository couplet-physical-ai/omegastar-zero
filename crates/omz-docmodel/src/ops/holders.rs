// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Rule 1 for block ops: only a `delete` of a block or of an ancestor removes content the server cannot read. A
//! batch whose result drops, retypes, reparents or reorders a block holding some (a holder) is refused.
use super::{BlockOp, OpError};
use crate::model::{Doc, Node};
use crate::yjs::UnknownElement;
use crate::yjs::{PageRead, UnreadBlock, WriteSource, check_unread_inline};
use std::collections::{HashMap, HashSet};
use yrs::{ReadTxn, XmlFragmentRef};

/// A parent: its nearest ancestor block id (`doc` for the page), then child indices through id-less nodes.
type Parent = (String, Vec<usize>);

/// Where a holder sits: type, parent, rank in document order, and the ids of the blocks above it.
struct Place {
    kind: String,
    parent: Parent,
    rank: usize,
    above: Vec<String>,
}

/// Refuses the batch when its result `next` does not keep every holder (read ids `holders`) of the read page in
/// place, as the same type, in the same order among the holders of its parent, unless a `delete` removed it.
pub(super) fn keeps(
    read: &PageRead,
    next: &Doc,
    holders: &HashSet<String>,
    ops: &[BlockOp],
) -> Result<(), OpError> {
    let before = places(read.doc.root(), holders);
    let after = places(next.root(), holders);
    let deleted = super::deleted_ids(ops, &read.aliases);
    let mut order: Vec<(&String, &Place)> = before.iter().collect();
    order.sort_by_key(|(_, p)| p.rank);
    let mut last: HashMap<&Parent, usize> = HashMap::new();
    for (id, was) in order {
        if deleted.contains(id) || was.above.iter().any(|a| deleted.contains(a)) {
            continue;
        }
        match verdict(was, after.get(id), last.get(&was.parent).copied()) {
            Ok(rank) => {
                last.insert(&was.parent, rank);
            }
            Err(reason) => {
                let index = op_index(ops, &read.aliases, id, &was.above);
                return Err(OpError::UnreadContent {
                    index,
                    block_id: id.clone(),
                    reason,
                });
            }
        }
    }
    Ok(())
}

/// Rule 2: a `replace` rewrites a textblock holding unread inline content as a whole-page JSON write would (the
/// same placement): refused when it drops a lossy element's text or does not say on which side an element stays.
pub(super) fn inline(
    txn: &impl ReadTxn,
    frag: &XmlFragmentRef,
    (read, next): (&PageRead, &Doc),
    ops: &[BlockOp],
) -> Result<(), OpError> {
    if !ops.iter().any(|op| matches!(op, BlockOp::Replace { .. })) {
        return Ok(());
    }
    let Err(refused) = check_unread_inline(txn, frag, next, WriteSource::Json) else {
        return Ok(());
    };
    let Some(b) = refused.blocks.first() else {
        return Ok(());
    };
    let above = ancestors(read.doc.root(), &b.block_id).unwrap_or_default();
    let index = op_index(ops, &read.aliases, &b.block_id, &above);
    Err(OpError::UnreadContent {
        index,
        block_id: b.block_id.clone(),
        reason: inline_reason(read, b),
    })
}

/// Names what the replacement does to the elements: the lossy texts it drops, the unknown elements it cannot side.
fn inline_reason(read: &PageRead, b: &UnreadBlock) -> String {
    let mut out = Vec::new();
    if !b.placeholders.is_empty() {
        let texts: Vec<String> = b.placeholders.iter().map(|p| format!("`{p}`")).collect();
        out.push(format!(
            "the replacement drops {}, the text of an element it cannot read",
            texts.join(", ")
        ));
    }
    if b.ambiguous {
        let here = |u: &&UnknownElement| u.in_block.as_deref() == Some(b.block_id.as_str());
        let tags: Vec<String> = read
            .damage
            .unknown
            .iter()
            .filter(here)
            .map(|u| format!("`{}`", u.tag))
            .collect();
        let what = if tags.is_empty() {
            "an element".to_string()
        } else {
            tags.join(", ")
        };
        out.push(format!(
            "the replacement changes text around {what} it cannot read without saying which side it is on"
        ));
    }
    out.join("; ")
}

/// Ids of the blocks above block `id` in `node` (outermost first); `None` when `id` is not there.
fn ancestors(node: &Node, id: &str) -> Option<Vec<String>> {
    if node.block_id() == Some(id) {
        return Some(Vec::new());
    }
    let mut above = node.content.iter().find_map(|c| ancestors(c, id))?;
    above.splice(0..0, node.block_id().map(String::from));
    Some(above)
}

/// The holder's rank in the result when it stays put (after `last`, the previous holder of its parent), else why not.
fn verdict(was: &Place, now: Option<&Place>, last: Option<usize>) -> Result<usize, String> {
    let Some(now) = now else {
        return Err("the batch leaves it out".into());
    };
    if now.kind != was.kind {
        return Err(format!("the batch makes it a `{}`", now.kind));
    }
    if now.parent != was.parent {
        return Err("the batch moves it to another parent".into());
    }
    if last.is_some_and(|r| r > now.rank) {
        return Err("the batch moves it past another block holding such content".into());
    }
    Ok(now.rank)
}

/// The first `replace` of the holder or of a block above it (else the first `replace`).
fn op_index(
    ops: &[BlockOp],
    aliases: &HashMap<String, String>,
    id: &str,
    above: &[String],
) -> usize {
    let hits = |t: &str| t == id || above.iter().any(|a| a == t);
    let own = ops
        .iter()
        .position(|op| replaced(op, aliases).is_some_and(hits));
    own.or_else(|| ops.iter().position(|op| replaced(op, aliases).is_some()))
        .unwrap_or(0)
}

fn replaced<'a>(op: &'a BlockOp, aliases: &'a HashMap<String, String>) -> Option<&'a str> {
    match op {
        BlockOp::Replace { block_id, .. } => {
            Some(aliases.get(block_id).unwrap_or(block_id).as_str())
        }
        BlockOp::Append { .. }
        | BlockOp::InsertAfter { .. }
        | BlockOp::InsertBefore { .. }
        | BlockOp::Delete { .. }
        | BlockOp::SetAttrs { .. }
        | BlockOp::ReplaceText { .. } => None,
    }
}

fn places(root: &Node, holders: &HashSet<String>) -> HashMap<String, Place> {
    let mut walk = Walk {
        holders,
        rank: 0,
        above: Vec::new(),
        out: HashMap::new(),
    };
    walk.children(root, &("doc".to_string(), Vec::new()));
    walk.out
}

struct Walk<'h> {
    holders: &'h HashSet<String>,
    rank: usize,
    above: Vec<String>,
    out: HashMap<String, Place>,
}

impl Walk<'_> {
    /// Notes every holder among the children of `node` (whose parent signature is `sig`) and below.
    fn children(&mut self, node: &Node, sig: &Parent) {
        for (i, c) in node.content.iter().enumerate() {
            self.rank += 1;
            let id = c.block_id().map(String::from);
            if let Some(id) = id.as_ref().filter(|id| self.holders.contains(*id)) {
                let place = Place {
                    kind: c.kind.clone(),
                    parent: sig.clone(),
                    rank: self.rank,
                    above: self.above.clone(),
                };
                self.out.insert(id.clone(), place);
            }
            let Some(id) = id else {
                self.children(c, &(sig.0.clone(), [sig.1.as_slice(), &[i]].concat()));
                continue;
            };
            self.above.push(id.clone());
            self.children(c, &(id, Vec::new()));
            self.above.pop();
        }
    }
}
