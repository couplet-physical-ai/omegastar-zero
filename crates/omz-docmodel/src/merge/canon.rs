// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The page read back block by block for markdown write-backs: a top-level block whose markdown the agent left
//! byte for byte (and whose id it carries) is its own canon; only the other blocks are read back, each alone.
use crate::model::{Doc, Node};
use std::collections::HashMap;
use std::ops::Range;

/// For each top-level block of `current`, the new top-level node whose source is the block's markdown unchanged.
pub(super) fn same_source(
    current: &Doc,
    chunks: &[String],
    new: &Node,
    spans: &[Range<usize>],
    md: &str,
) -> Vec<Option<usize>> {
    let mut out = vec![None; chunks.len()];
    if spans.len() != new.content.len() {
        return out;
    }
    let tops: HashMap<&str, usize> = current
        .blocks()
        .iter()
        .enumerate()
        .filter_map(|(i, b)| b.block_id().map(|id| (id, i)))
        .collect();
    for (j, (n, r)) in new.content.iter().zip(spans).enumerate() {
        let Some(i) = n.block_id().and_then(|id| tops.get(id)).copied() else {
            continue;
        };
        let same = md
            .get(r.clone())
            .zip(chunks.get(i))
            .is_some_and(|(s, c)| s.trim_matches('\n') == c);
        if let Some(slot) = out.get_mut(i).filter(|s| same && s.is_none()) {
            *slot = Some(j);
        }
    }
    out
}

/// The only block a markdown chunk read back to.
pub(super) fn single(root: &Node) -> Option<&Node> {
    match root.content.as_slice() {
        [b] => Some(b),
        _ => None,
    }
}
