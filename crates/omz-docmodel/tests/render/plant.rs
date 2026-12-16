//! Lenient Yjs pages for tests: any ProseMirror JSON tree, known node types or not, written the y-prosemirror way.
use omz_docmodel::FRAGMENT;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use yrs::types::Delta;
use yrs::types::xml::{XmlDeltaPrelim, XmlFragment, XmlIn};
use yrs::{Any, Doc as YDoc, In, Transact, TransactionMut, Xml, XmlElementPrelim, XmlFragmentRef};

/// A Yjs page holding `doc` (a `{"type": "doc", "content": [...]}` tree) exactly as written.
pub fn page(doc: &Value) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    {
        let mut txn = y.transact_mut();
        plant(&mut txn, &frag, content(doc));
    }
    (y, frag)
}

fn content(n: &Value) -> &[Value] {
    n["content"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
}

/// Elements named by type with their non-null attrs; each run of text nodes one `XmlText` whose formatting
/// attributes are the marks (`{bold: {}}`).
pub fn plant<F: XmlFragment>(txn: &mut TransactionMut, parent: &F, nodes: &[Value]) {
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

fn flush<F: XmlFragment>(txn: &mut TransactionMut, parent: &F, run: &mut Vec<Delta<In>>) {
    if !run.is_empty() {
        let delta = std::mem::take(run);
        parent.push_back(
            txn,
            XmlIn::Text(XmlDeltaPrelim {
                attributes: HashMap::new(),
                delta,
            }),
        );
    }
}
