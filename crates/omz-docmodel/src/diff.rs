//! Top-level block diff between two versions (history compare), matched by blockId.
use crate::model::{Doc, Node};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::ops;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Removed,
    Changed,
    /// The block moved (its content may also have changed: compare `before` and `after`).
    Moved,
}

/// One block that differs between `a` and `b`, in reading order of `b` (removed blocks where they were).
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct BlockChange {
    pub change: ChangeKind,
    #[serde(rename = "blockId")]
    pub block_id: Option<String>,
    #[serde(rename = "beforeIndex")]
    pub before_index: Option<usize>,
    #[serde(rename = "afterIndex")]
    pub after_index: Option<usize>,
    pub before: Option<Node>,
    pub after: Option<Node>,
}

/// The changed, added, removed and moved top-level blocks from `a` to `b`. Unchanged blocks are omitted.
pub fn diff(a: &Doc, b: &Doc) -> Vec<BlockChange> {
    let (old, new) = (a.blocks(), b.blocks());
    let in_new: HashMap<&str, usize> = new
        .iter()
        .enumerate()
        .filter_map(|(j, n)| n.block_id().map(|id| (id, j)))
        .collect();
    let pairs: Vec<(usize, usize)> = old
        .iter()
        .enumerate()
        .filter_map(|(i, o)| o.block_id().and_then(|id| in_new.get(id)).map(|&j| (i, j)))
        .collect();
    let steady = super::yjs::longest_increasing(&pairs);
    let matched_new: HashMap<usize, usize> = pairs.iter().map(|&(i, j)| (j, i)).collect();
    let steady_old: HashSet<usize> = steady.iter().map(|p| p.0).collect();
    let steady_by_new: HashMap<usize, usize> = steady.iter().map(|&(i, j)| (j, i)).collect();
    let matched_old: HashSet<usize> = pairs.iter().map(|p| p.0).collect();
    let mut out = Vec::new();
    let mut next_old = 0;
    for (j, n) in new.iter().enumerate() {
        if let Some(&i) = steady_by_new.get(&j) {
            push_removed(&mut out, old, &matched_old, next_old..i);
            next_old = i + 1;
        }
        push_new(
            &mut out,
            (old, j, n),
            matched_new.get(&j).copied(),
            &steady_old,
        );
    }
    push_removed(&mut out, old, &matched_old, next_old..old.len());
    out
}

fn push_new(
    out: &mut Vec<BlockChange>,
    at: (&[Node], usize, &Node),
    from: Option<usize>,
    steady: &HashSet<usize>,
) {
    let (old, j, n) = at;
    let change = match from {
        None => ChangeKind::Added,
        Some(i) if !steady.contains(&i) => ChangeKind::Moved,
        Some(i) if old.get(i) != Some(n) => ChangeKind::Changed,
        Some(_) => return,
    };
    out.push(BlockChange {
        change,
        block_id: n.block_id().map(String::from),
        before_index: from,
        after_index: Some(j),
        before: from.and_then(|i| old.get(i)).cloned(),
        after: Some(n.clone()),
    });
}

fn push_removed(
    out: &mut Vec<BlockChange>,
    old: &[Node],
    matched_old: &HashSet<usize>,
    range: ops::Range<usize>,
) {
    for i in range.filter(|i| !matched_old.contains(i)) {
        let Some(node) = old.get(i) else { continue };
        out.push(BlockChange {
            change: ChangeKind::Removed,
            block_id: node.block_id().map(String::from),
            before_index: Some(i),
            after_index: None,
            before: Some(node.clone()),
            after: None,
        });
    }
}
