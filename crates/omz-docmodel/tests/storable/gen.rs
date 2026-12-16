//! Property: arbitrary Yjs content (known and unknown elements, any attrs, text with U+0000 and controls, any
//! formatting) reads into a document whose every derived string is storable and round-trips through `serde_json`.
use super::{doc_storable, storable, storable_json};
use omz_docmodel::{FRAGMENT, HtmlOpts, MarkdownOpts, read_full, render_page};
use proptest::prelude::*;
use serde_json::{Value, json};
use std::env;
use yrs::types::Attrs;
use yrs::{
    Any, Doc as YDoc, Text, Transact, TransactionMut, Xml, XmlElementPrelim, XmlFragment,
    XmlTextPrelim,
};

/// One planted Yjs child.
#[derive(Clone, Debug)]
enum Y {
    El(String, Vec<(String, Value)>, Vec<Y>),
    Text(Vec<(String, Vec<(String, Value)>)>),
}

const TAGS: &[&str] = &[
    "paragraph",
    "heading",
    "bulletList",
    "orderedList",
    "listItem",
    "taskList",
    "taskItem",
    "blockquote",
    "codeBlock",
    "table",
    "tableRow",
    "tableCell",
    "tableHeader",
    "image",
    "file",
    "linkCard",
    "embed",
    "panel",
    "expand",
    "columns",
    "column",
    "mention",
    "date",
    "status",
    "emoji",
    "math",
    "entityLink",
    "pageLink",
    "hardBreak",
    "decisionList",
    "decisionItem",
    "mathBlock",
    "__proto__",
    "constructor",
    "fut\u{0}ure",
];
const KEYS: &[&str] = &[
    "blockId",
    "level",
    "textAlign",
    "indent",
    "language",
    "title",
    "label",
    "email",
    "id",
    "kind",
    "text",
    "alt",
    "caption",
    "src",
    "url",
    "href",
    "latex",
    "name",
    "char",
    "colspan",
    "colwidth",
    "width",
    "tone",
    "date",
    "__proto__",
    "x\u{0}y",
];
const MARKS: &[&str] = &[
    "bold",
    "italic",
    "code",
    "link",
    "highlight",
    "textColor",
    "comment--AbCd1234",
    "fut\u{0}",
];

fn text() -> impl Strategy<Value = String> {
    let chars = prop::sample::select(vec![
        'a', 'é', ' ', '\n', '\u{0}', '\u{1}', '\u{1f}', '\u{7f}', '\u{feff}', '<', '&', '😀',
    ]);
    prop::collection::vec(chars, 0..12).prop_map(|c| c.into_iter().collect())
}

fn value() -> impl Strategy<Value = Value> {
    prop_oneof![
        text().prop_map(Value::from),
        prop::sample::select(vec![
            "pgen000001",
            "https://a.example/\u{0}",
            "a@b.c",
            "2026-11-13",
            "rust"
        ])
        .prop_map(Value::from),
        any::<i32>().prop_map(Value::from),
        Just(json!(1e300)),
        any::<bool>().prop_map(Value::from),
        prop::collection::vec(text().prop_map(Value::from), 0..3).prop_map(Value::Array),
    ]
}

fn attrs() -> impl Strategy<Value = Vec<(String, Value)>> {
    prop::collection::vec(
        (prop::sample::select(KEYS).prop_map(String::from), value()),
        0..4,
    )
}

fn y() -> impl Strategy<Value = Y> {
    let mark = (
        prop::sample::select(MARKS).prop_map(String::from),
        prop_oneof![
            Just(json!({})),
            value().prop_map(|v| json!({"href": v, "color": v}))
        ],
    );
    let run = (text(), prop::collection::vec(mark, 0..2));
    let leaf = prop::collection::vec(run, 1..3).prop_map(Y::Text);
    leaf.prop_recursive(4, 48, 4, |inner| {
        let tag = prop::sample::select(TAGS).prop_map(String::from);
        (tag, attrs(), prop::collection::vec(inner, 0..4)).prop_map(|(t, a, k)| Y::El(t, a, k))
    })
}

fn any_of(v: &Value) -> Any {
    Any::from_json(&v.to_string()).unwrap_or(Any::Null)
}

fn build<P: XmlFragment>(txn: &mut TransactionMut<'_>, parent: &P, node: &Y) {
    match node {
        Y::El(tag, attrs, kids) => {
            let e = parent.push_back(txn, XmlElementPrelim::empty(tag.as_str()));
            for (k, v) in attrs {
                e.insert_attribute(txn, k.as_str(), any_of(v));
            }
            for k in kids.iter() {
                build(txn, &e, k);
            }
        }
        Y::Text(runs) => {
            let t = parent.push_back(txn, XmlTextPrelim::new(""));
            for (s, marks) in runs {
                let attrs: Attrs = marks
                    .iter()
                    .map(|(k, v)| (k.as_str().into(), any_of(v)))
                    .collect();
                let at = t.len(txn);
                t.insert_with_attributes(txn, at, s, attrs);
            }
        }
    }
}

fn cases() -> u32 {
    env::var("DOCMODEL_CASES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(128)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: cases(), failure_persistence: None, ..ProptestConfig::default() })]

    #[test]
    fn yjs_reads_are_storable(planted in prop::collection::vec(y(), 1..6)) {
        let doc = YDoc::new();
        let frag = doc.get_or_insert_xml_fragment(FRAGMENT);
        {
            let mut txn = doc.transact_mut();
            for n in planted.iter() { build(&mut txn, &frag, n); }
        }
        let txn = doc.transact();
        let read = read_full(&txn, &frag);
        prop_assert!(doc_storable(&read.doc).is_ok(), "{:?}: {:?}", doc_storable(&read.doc), read.doc.to_json());
        prop_assert!(storable_json(&serde_json::to_value(&read.damage).unwrap_or_default()).is_ok(), "{:?}", read.damage);
        let page = render_page(&txn, &frag);
        let outs = [page.text(), page.markdown(&MarkdownOpts::default()), page.html(&HtmlOpts::default())];
        prop_assert!(outs.iter().all(|s| storable(s)), "U+0000 in a render: {outs:?}");
    }
}
