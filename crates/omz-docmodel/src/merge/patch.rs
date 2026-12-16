// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! A paired subtree the format reads back in another shape (lists past its reader's depth): when the agent kept
//! that shape and changed only attrs and inline content of nodes with ids, the stored subtree takes the changes.
use super::edited::{attrs, textlike};
use super::index::{attrs_equal, is_block};
use crate::model::Node;
use crate::validate::MAX_DEPTH;
use std::collections::HashMap;

/// `stored` with the changes from `canon` (its read-back) to `new`, if `new` has `canon`'s shape and every changed
/// node has an id that names a node of `stored` of the same content class.
pub(super) fn patch(stored: &Node, canon: &Node, new: &Node) -> Option<Node> {
    let mut changes = HashMap::new();
    changed(canon, new, &mut changes, 0)?;
    let mut out = stored.clone();
    let mut left = changes.len();
    apply(&mut out, &changes, &mut left, 0)?;
    (left == 0).then_some(out)
}

type Changes<'a> = HashMap<&'a str, (&'a Node, &'a Node)>;

/// Records each node of `k` whose own attrs or inline content `n` changed; `None` when the shapes differ.
fn changed<'a>(k: &'a Node, n: &'a Node, out: &mut Changes<'a>, depth: usize) -> Option<()> {
    let same_node = k.kind == n.kind && k.block_id() == n.block_id() && depth <= MAX_DEPTH;
    let (kb, nb): (Vec<&Node>, Vec<&Node>) = (blocks(k).collect(), blocks(n).collect());
    if !same_node || kb.len() != nb.len() {
        return None;
    }
    let inline_same = k
        .content
        .iter()
        .filter(|c| !is_block(c))
        .eq(n.content.iter().filter(|c| !is_block(c)));
    if !inline_same || !attrs_equal(k, n) {
        out.insert(k.block_id()?, (k, n));
    }
    kb.into_iter()
        .zip(nb)
        .try_for_each(|(a, b)| changed(a, b, out, depth + 1))
}

fn blocks(n: &Node) -> impl Iterator<Item = &Node> {
    n.content.iter().filter(|c| is_block(c))
}

/// Applies the changes to the nodes of `n` holding their ids; `left` counts the ones not found yet.
fn apply(n: &mut Node, changes: &Changes<'_>, left: &mut usize, depth: usize) -> Option<()> {
    if depth > MAX_DEPTH {
        return Some(());
    }
    if let Some(&(k, new)) = n.block_id().and_then(|id| changes.get(id)) {
        if textlike(&n.kind) != textlike(&k.kind) {
            return None;
        }
        n.attrs = attrs(&n.attrs, &k.attrs, &new.attrs);
        if textlike(&n.kind) {
            n.content = super::inline::merge(&n.content, &k.content, &new.content);
        }
        *left = left.saturating_sub(1);
    }
    n.content
        .iter_mut()
        .filter(|c| is_block(c))
        .try_for_each(|c| apply(c, changes, left, depth + 1))
}
