// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The structural edit of one parent: which old children go, and which new nodes go into which slot (slot `s` is
//! before old child `s`; the last slot is the end). Unread children and reduced holders stay where they are.
use super::Cx;
use crate::model::Node;
use crate::yjs::emit::insert_node;
use crate::yjs::held::{holds, without_held};
use crate::yjs::kids::{Kids, Old};
use std::collections::HashSet;
use yrs::TransactionMut;
use yrs::types::xml::XmlFragment;

pub(super) struct Plan<'n> {
    delete: Vec<bool>,
    slots: Vec<Vec<&'n Node>>,
}

impl Plan<'_> {
    /// Per old child: deleted (with everything inside).
    pub(super) fn deleted(&self) -> &[bool] {
        &self.delete
    }
}

/// New nodes between two paired children go where a deleted or reduced child with one of their ids was, else right
/// after the previous paired child; after the last paired one they go to the end, after unread children.
pub(super) fn plan<'n>(
    kids: &Kids,
    (pair, reduce): (&[Option<usize>], &[bool]),
    new: &'n [Node],
) -> Plan<'n> {
    let n = kids.kids.len();
    let gone = |k: usize| {
        pair.get(k).is_some_and(Option::is_none)
            && kids
                .kids
                .get(k)
                .is_some_and(|kid| !matches!(kid.old, Old::Keep))
    };
    let delete: Vec<bool> = (0..n)
        .map(|k| gone(k) && !reduce.get(k).copied().unwrap_or(false))
        .collect();
    let left: Vec<bool> = (0..n).map(gone).collect();
    let pairs: Vec<(usize, usize)> = pair
        .iter()
        .enumerate()
        .filter_map(|(k, j)| Some((k, (*j)?)))
        .collect();
    let mut slots: Vec<Vec<&Node>> = vec![Vec::new(); n + 1];
    let mut prev: Option<(usize, usize)> = None;
    for g in 0..=pairs.len() {
        let next = pairs.get(g).copied();
        let (ka, ja) = prev.map_or((0, 0), |(k, j)| (k + 1, j + 1));
        let (kb, jb) = next.unwrap_or((n, new.len()));
        let span = new.get(ja..jb).unwrap_or(&[]);
        let slot = match (recreated(kids, &left, (ka, kb), span), next) {
            (Some(k), _) => k,
            (None, Some(_)) => ka,
            (None, None) => n,
        };
        if let Some(s) = slots.get_mut(slot) {
            s.extend(span);
        }
        prev = next;
    }
    Plan { delete, slots }
}

/// The first unpaired read child in `[a, b)` whose blockId one of `span` carries.
fn recreated(kids: &Kids, left: &[bool], (a, b): (usize, usize), span: &[Node]) -> Option<usize> {
    let ids: HashSet<&str> = span.iter().filter_map(Node::block_id).collect();
    if ids.is_empty() {
        return None;
    }
    (a..b).find(|&k| {
        left.get(k) == Some(&true)
            && kids
                .node(k)
                .and_then(Node::block_id)
                .is_some_and(|id| ids.contains(id))
    })
}

/// Applies a plan back to front, so every index still counts only untouched children; deletions go in ranges.
pub(super) fn execute<F: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    cx: &mut Cx<'_>,
    parent: &F,
    plan: &Plan<'_>,
) {
    let mut pending: Option<(u32, u32)> = None;
    for s in (0..plan.slots.len()).rev() {
        let at = u32::try_from(s).unwrap_or(u32::MAX);
        if let Some(slot) = plan.slots.get(s).filter(|v| !v.is_empty()) {
            flush(txn, parent, pending.take());
            for node in slot.iter().rev() {
                insert_new(txn, cx, parent, at, node);
            }
        }
        let Some(k) = s
            .checked_sub(1)
            .filter(|&k| plan.delete.get(k) == Some(&true))
        else {
            continue;
        };
        let k = u32::try_from(k).unwrap_or(u32::MAX);
        pending = match pending {
            Some((a, len)) if a == k + 1 => Some((k, len + 1)),
            other => {
                flush(txn, parent, other);
                Some((k, 1))
            }
        };
    }
    flush(txn, parent, pending);
}

/// Inserts a new block; one carrying an id an unread element holds gets a fresh id (ids stay unique).
fn insert_new<F: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    cx: &mut Cx<'_>,
    parent: &F,
    at: u32,
    node: &Node,
) {
    let el = if holds(node, &cx.held) {
        insert_node(txn, parent, at, &without_held(node, &cx.held))
    } else {
        insert_node(txn, parent, at, node)
    };
    cx.keep.inserted(el);
}

fn flush<F: XmlFragment>(txn: &mut TransactionMut<'_>, parent: &F, range: Option<(u32, u32)>) {
    if let Some((at, len)) = range.filter(|&(at, len)| at.saturating_add(len) <= parent.len(txn)) {
        parent.remove_range(txn, at, len);
    }
}
