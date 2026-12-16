// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! New Yjs content from model nodes: elements, attributes (JSON values, null never stored), text runs with marks.
//! Children are inserted back to front at index 0, so building a node costs O(children), not O(children²).
use crate::model::{Mark, Node};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use yrs::types::Attrs;
use yrs::types::xml::XmlFragment;
use yrs::{Any, In, Text, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlTextPrelim};

/// Largest integer JS represents exactly (`Number.MAX_SAFE_INTEGER`).
pub(super) const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

/// Inserts `node` as an element at `index` of `parent` (clamped to the parent's length).
pub(super) fn insert_node<F: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    parent: &F,
    index: u32,
    node: &Node,
) -> XmlElementRef {
    let index = index.min(parent.len(txn));
    let el = parent.insert(txn, index, XmlElementPrelim::empty(node.kind.as_str()));
    for (k, v) in &node.attrs {
        set_attr(txn, &el, k, v);
    }
    insert_children(txn, &el, 0, &node.content);
    el
}

/// Inserts `content` (text nodes grouped into one `XmlText` per run, other nodes as elements) at `index`.
pub(super) fn insert_children<F: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    el: &F,
    index: u32,
    content: &[Node],
) {
    for group in groups(content).into_iter().rev() {
        match group {
            Group::Text(run) => insert_run(txn, el, index, run),
            Group::Node(n) => {
                insert_node(txn, el, index, n);
            }
        }
    }
}

enum Group<'a> {
    Text(&'a [Node]),
    Node(&'a Node),
}

fn groups(content: &[Node]) -> Vec<Group<'_>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < content.len() {
        let start = i;
        while content.get(i).is_some_and(Node::is_text) {
            i += 1;
        }
        if i > start {
            out.push(Group::Text(content.get(start..i).unwrap_or_default()));
        } else {
            out.extend(content.get(i).map(Group::Node));
            i += 1;
        }
    }
    out
}

/// One `XmlText` at `index` holding the text nodes of `run`, each with its marks.
pub(super) fn insert_run<F: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    el: &F,
    index: u32,
    run: &[Node],
) {
    let xt = el.insert(txn, index.min(el.len(txn)), XmlTextPrelim::new(""));
    for n in run {
        let at = xt.len(txn);
        xt.insert_with_attributes(
            txn,
            at,
            n.text.as_deref().unwrap_or(""),
            mark_attrs(&n.marks),
        );
    }
}

/// Sets one attribute; null removes it (y-prosemirror never stores null). A stored value too deep for yrs to
/// delete (`write::deep`) stays.
pub(super) fn set_attr(txn: &mut TransactionMut<'_>, el: &XmlElementRef, k: &str, v: &Value) {
    let old = el.get_attribute(txn, k);
    if old
        .clone()
        .is_some_and(|o| !super::write::deep::value_fits(&*txn, o))
    {
        return;
    }
    if v.is_null() {
        if old.is_some() {
            el.remove_attribute(txn, &k);
        }
        return;
    }
    if let Some(any) = json_to_any(v) {
        el.insert_attribute(txn, k, In::Any(any));
    }
}

/// Marks as text formatting attributes: `{bold: {}}`, `{link: {href}}`.
pub(super) fn mark_attrs(marks: &[Mark]) -> Attrs {
    marks
        .iter()
        .map(|m| {
            let attrs: HashMap<String, Any> = m
                .attrs
                .iter()
                .filter_map(|(k, v)| json_to_any(v).map(|a| (k.clone(), a)))
                .collect();
            (Arc::from(m.kind.as_str()), Any::Map(Arc::new(attrs)))
        })
        .collect()
}

/// JSON → Yjs `Any`. Safe integers stay integers (JS reads numbers); anything larger is written as a float, so
/// yrs never encodes a `BigInt`, which the editor's attr checks refuse (and then delete the element).
pub(super) fn json_to_any(v: &Value) -> Option<Any> {
    match v {
        Value::Number(n) if !(n.is_f64() || n.as_f64().is_some_and(|f| f.abs() <= MAX_SAFE)) => {
            n.as_f64().map(Any::from)
        }
        Value::Array(a) => Some(Any::Array(
            a.iter()
                .map(json_to_any)
                .collect::<Option<Vec<Any>>>()?
                .into(),
        )),
        Value::Object(m) => {
            let map: Option<HashMap<String, Any>> = m
                .iter()
                .map(|(k, v)| json_to_any(v).map(|a| (k.clone(), a)))
                .collect();
            Some(Any::Map(Arc::new(map?)))
        }
        Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => {
            serde_json::from_value::<Any>(v.clone()).ok()
        }
    }
}
