//! Block ids stored on elements the reader does not read (unknown, unreadable, too deep, or inside one): no write
//! gives such an id to another block, so the unread element keeps it and ids stay unique in the fragment.
use super::damage::unreadable_reason;
use super::values::out_to_json;
use crate::ids::{is_block_id, new_block_id};
use crate::model::Node;
use crate::schema::schema;
use crate::validate::MAX_DEPTH;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::iter;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{ReadTxn, Xml, XmlElementRef};

/// Every valid blockId stored on an unread element or inside one (iterative: any depth, no recursion).
pub(crate) fn held_ids<T: ReadTxn, F: XmlFragment>(txn: &T, frag: &F) -> HashSet<String> {
    let mut out = HashSet::new();
    let mut stack: Vec<(XmlElementRef, usize, bool)> =
        elements(txn, frag).map(|e| (e, 2, false)).collect();
    while let Some((el, depth, inside)) = stack.pop() {
        let unread = inside || is_unread(txn, &el, depth);
        if unread && let Some(id) = stored_id(txn, &el) {
            out.insert(id);
        }
        stack.extend(elements(txn, &el).map(|c| (c, depth + 1, unread)));
    }
    out
}

fn elements<'a, T: ReadTxn, F: XmlFragment>(
    txn: &'a T,
    parent: &F,
) -> impl Iterator<Item = XmlElementRef> + 'a {
    parent.children(txn).filter_map(|c| match c {
        XmlOut::Element(e) => Some(e),
        XmlOut::Fragment(_) | XmlOut::Text(_) => None,
    })
}

fn stored_id<T: ReadTxn>(txn: &T, el: &XmlElementRef) -> Option<String> {
    let v = el.get_attribute(txn, "blockId").and_then(out_to_json)?;
    v.as_str().filter(|s| is_block_id(s)).map(String::from)
}

fn is_unread<T: ReadTxn>(txn: &T, el: &XmlElementRef, depth: usize) -> bool {
    let Some((_, spec)) = schema().node(el.tag()) else {
        return true;
    };
    if spec.inline {
        return false;
    }
    if depth >= MAX_DEPTH {
        return !super::read::fits_at_limit(txn, el);
    }
    if !spec.has_required() {
        return false;
    }
    let attrs: Map<String, Value> = el
        .attributes(txn)
        .filter_map(|(k, v)| Some((k.to_string(), out_to_json(v)?)))
        .collect();
    unreadable_reason(el.tag(), &attrs).is_some()
}

/// True when `node` or a descendant carries an id in `held`.
pub(super) fn holds(node: &Node, held: &HashSet<String>) -> bool {
    node.block_id().is_some_and(|id| held.contains(id))
        || node.content.iter().any(|c| holds(c, held))
}

/// `node` with every id in `held` replaced by a fresh one.
pub(super) fn without_held(node: &Node, held: &HashSet<String>) -> Node {
    let mut n = node.clone();
    reissue(&mut n, held);
    n
}

fn reissue(n: &mut Node, held: &HashSet<String>) {
    if n.block_id().is_some_and(|id| held.contains(id)) {
        let fresh = iter::repeat_with(new_block_id)
            .find(|id| !held.contains(id))
            .unwrap_or_default();
        n.attrs.insert("blockId".into(), Value::String(fresh));
    }
    n.content.iter_mut().for_each(|c| reissue(c, held));
}
