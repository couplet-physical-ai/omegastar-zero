// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Yjs pages with unread inline elements planted between text runs (any JSON tree, known node types or not), and
//! what a test sees of them: each element's item and string, and each textblock as a line with `[tag]` tokens.
#![expect(
    clippy::fn_params_excessive_bools,
    reason = "test helpers take the case flags as plain bools"
)]
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#![expect(
    clippy::panic_in_result_fn,
    reason = "proptest bodies return Result and assert inside"
)]
use omz_docmodel::{
    Doc, FRAGMENT, UnreadInline, WriteSource, check_unread_inline, validate, write_y,
    write_y_checked,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::mem;
use std::sync::Arc;
use yrs::branch::Branch;
use yrs::types::Delta;
use yrs::types::text::YChange;
use yrs::types::xml::{XmlDeltaPrelim, XmlFragment, XmlIn, XmlOut};
use yrs::updates::encoder::Encode;
use yrs::{
    Any, Doc as YDoc, GetString, ID, In, OffsetKind, Options, Out, ReadTxn, StateVector, Text,
    Transact, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragmentRef,
};

/// Tags planted as unread inline elements: an unknown type and atoms missing a required attr.
pub(crate) const UNREAD: [&str; 3] = ["futureInline", "entityLink", "date"];

pub(crate) fn ydoc(utf16: bool) -> (YDoc, XmlFragmentRef) {
    let offset_kind = if utf16 {
        OffsetKind::Utf16
    } else {
        OffsetKind::Bytes
    };
    let y = YDoc::with_options(Options {
        offset_kind,
        ..Options::default()
    });
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    (y, frag)
}

/// A Yjs page holding `doc` (`{"type": "doc", "content": [...]}`) exactly as written.
pub(crate) fn page(doc: &Value, utf16: bool) -> (YDoc, XmlFragmentRef) {
    let (y, frag) = ydoc(utf16);
    {
        let mut txn = y.transact_mut();
        plant(&mut txn, &frag, content(doc));
    }
    (y, frag)
}

fn content(n: &Value) -> &[Value] {
    n["content"].as_array().map_or_default(Vec::as_slice)
}

/// Elements named by type with their non-null attrs; each run of text nodes one `XmlText` (marks as formatting).
pub(crate) fn plant<F: XmlFragment>(txn: &mut TransactionMut<'_>, parent: &F, nodes: &[Value]) {
    let mut run: Vec<Delta<In>> = Vec::new();
    for n in nodes {
        if n["type"] == "text" {
            run.push(text(n));
            continue;
        }
        flush(txn, parent, &mut run);
        let el = parent.push_back(
            txn,
            XmlElementPrelim::empty(n["type"].as_str().unwrap_or("")),
        );
        for (k, v) in n["attrs"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(_, v)| !v.is_null())
        {
            el.insert_attribute(txn, k.as_str(), any(v));
        }
        plant(txn, &el, content(n));
    }
    flush(txn, parent, &mut run);
}

fn any(v: &Value) -> Any {
    Any::from_json(&v.to_string()).unwrap_or_else(|e| panic!("{v}: {e}"))
}

fn text(n: &Value) -> Delta<In> {
    let empty = json!({});
    let marks = n["marks"].as_array().into_iter().flatten();
    let attrs: HashMap<Arc<str>, Any> = marks
        .map(|m| {
            (
                Arc::from(m["type"].as_str().unwrap_or("")),
                any(m.get("attrs").unwrap_or(&empty)),
            )
        })
        .collect();
    let attrs = (!attrs.is_empty()).then(|| Box::new(attrs));
    Delta::Inserted(In::Any(Any::from(n["text"].as_str().unwrap_or(""))), attrs)
}

fn flush<F: XmlFragment>(txn: &mut TransactionMut<'_>, parent: &F, run: &mut Vec<Delta<In>>) {
    if !run.is_empty() {
        let delta = mem::take(run);
        parent.push_back(
            txn,
            XmlIn::Text(XmlDeltaPrelim {
                attributes: HashMap::new(),
                delta,
            }),
        );
    }
}

/// One planted element as stored: its Yjs item, its XML string (attrs and content) and its textblock's id.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Seen {
    pub item: ID,
    pub xml: String,
    pub block: Option<String>,
}

/// Every element with a tag in `UNREAD`, in document order.
pub(crate) fn unread(y: &YDoc, frag: &XmlFragmentRef) -> Vec<Seen> {
    let txn = y.transact();
    let mut out = Vec::new();
    walk(&txn, frag, None, &mut out);
    out
}

fn walk<T: ReadTxn, F: XmlFragment>(
    txn: &T,
    parent: &F,
    block: Option<String>,
    out: &mut Vec<Seen>,
) {
    for c in parent.children(txn) {
        let XmlOut::Element(e) = c else { continue };
        if UNREAD.contains(&e.tag().as_ref()) {
            out.push(Seen {
                item: item_of(&e),
                xml: e.get_string(txn),
                block: block.clone(),
            });
            continue;
        }
        let id = e.get_attribute(txn, "blockId").map(|v| v.to_string(txn));
        walk(txn, &e, id.or_else(|| block.clone()), out);
    }
}

pub(crate) fn item_of(e: &XmlElementRef) -> ID {
    let branch: &Branch = e.as_ref();
    match branch.id() {
        yrs::BranchID::Nested(id) => id,
        yrs::BranchID::Root(_) => panic!("an element is never a root"),
    }
}

/// The textblock stored under `id` as one line: text runs as their text, elements as `[tag]`.
pub(crate) fn line(y: &YDoc, frag: &XmlFragmentRef, id: &str) -> Option<String> {
    let txn = y.transact();
    let el = find(&txn, frag, id)?;
    let mut out = String::new();
    for c in el.children(&txn) {
        match c {
            XmlOut::Text(t) => {
                for d in t.diff(&txn, YChange::identity) {
                    if let Out::Any(Any::String(s)) = d.insert {
                        out.push_str(&s);
                    }
                }
            }
            XmlOut::Element(e) => write!(out, "[{}]", e.tag()).unwrap_or_default(),
            XmlOut::Fragment(_) => {}
        }
    }
    Some(out)
}

fn find<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F, id: &str) -> Option<XmlElementRef> {
    for c in parent.children(txn) {
        let XmlOut::Element(e) = c else { continue };
        if e.get_attribute(txn, "blockId")
            .is_some_and(|v| v.to_string(txn) == id)
        {
            return Some(e);
        }
        if let Some(hit) = find(txn, &e, id) {
            return Some(hit);
        }
    }
    None
}

/// The whole state (state vector, update), to tell "nothing written" apart.
pub(crate) fn state(y: &YDoc) -> (Vec<u8>, Vec<u8>) {
    let txn = y.transact();
    (
        txn.state_vector().encode_v1(),
        txn.encode_state_as_update_v1(&StateVector::default()),
    )
}

/// What the server does for a whole-page write (`write_y_checked`); the check alone must agree with it.
pub(crate) fn save(
    y: &YDoc,
    frag: &XmlFragmentRef,
    next: &Doc,
    source: WriteSource<'_>,
) -> Result<(), UnreadInline> {
    let mut txn = y.transact_mut();
    let alone = check_unread_inline(&txn, frag, next, source);
    let done = write_y_checked(&mut txn, frag, next, source).map(drop);
    assert_eq!(
        alone, done,
        "check_unread_inline and write_y_checked disagree"
    );
    done
}

/// The two-call form: the check, then plain `write_y` when it passes.
pub(crate) fn save_plain(
    y: &YDoc,
    frag: &XmlFragmentRef,
    next: &Doc,
    source: WriteSource<'_>,
) -> Result<(), UnreadInline> {
    let mut txn = y.transact_mut();
    check_unread_inline(&txn, frag, next, source)?;
    write_y(&mut txn, frag, next);
    Ok(())
}

/// `doc` with the first `from` in the text of block `id` replaced by `to` (strictly validated).
pub(crate) fn edit(doc: &Doc, id: &str, from: &str, to: &str) -> Doc {
    let mut json = doc.to_json();
    let done = edit_node(&mut json, id, from, to);
    assert!(done, "`{from}` not in block {id}");
    validate(json).unwrap_or_else(|e| panic!("edited doc invalid: {e}"))
}

fn edit_node(n: &mut Value, id: &str, from: &str, to: &str) -> bool {
    let mine = n_id(n) == Some(id);
    let Some(kids) = n.get_mut("content").and_then(Value::as_array_mut) else {
        return false;
    };
    if !mine {
        return kids.iter_mut().any(|c| edit_node(c, id, from, to));
    }
    for k in kids.iter_mut() {
        let Some(t) = k["text"].as_str().filter(|t| t.contains(from)) else {
            continue;
        };
        k["text"] = Value::String(t.replacen(from, to, 1));
        return true;
    }
    false
}

fn n_id(n: &Value) -> Option<&str> {
    n["attrs"]["blockId"].as_str()
}

/// `doc` without the block `id` (at any depth).
pub(crate) fn without(doc: &Doc, id: &str) -> Doc {
    let mut json = doc.to_json();
    drop_node(&mut json, id);
    validate(json).unwrap_or_else(|e| panic!("doc without {id} invalid: {e}"))
}

fn drop_node(n: &mut Value, id: &str) {
    if let Some(kids) = n.get_mut("content").and_then(Value::as_array_mut) {
        kids.retain(|c| n_id(c) != Some(id));
        for c in kids.iter_mut() {
            drop_node(c, id);
        }
    }
}
