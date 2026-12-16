// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The docs-editor reviewer's probe, stored straight into Yjs by a hostile client: CSS in `textAlign` and a column
//! width, quotes in a code language and a panel kind, huge spans, `constructor` / `__proto__` elements.
use omz_docmodel::{
    BlockOp, FRAGMENT, HtmlOpts, MarkdownOpts, apply_ops, read_full, render_html, render_markdown,
    to_html, validate,
};
use serde_json::{Value, json};
use yrs::{
    Any, Doc as YDoc, Transact, TransactionMut, Xml, XmlElementPrelim, XmlElementRef, XmlFragment,
    XmlTextPrelim,
};

fn el<P: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    parent: &P,
    tag: &str,
    attrs: &[(&str, Value)],
) -> XmlElementRef {
    let e = parent.push_back(txn, XmlElementPrelim::empty(tag));
    for (k, v) in attrs {
        let any = Any::from_json(&v.to_string()).unwrap_or_else(|e| panic!("{e}"));
        e.insert_attribute(txn, *k, any);
    }
    e
}

fn para<P: XmlFragment>(
    txn: &mut TransactionMut<'_>,
    parent: &P,
    attrs: &[(&str, Value)],
    text: &str,
) -> XmlElementRef {
    let p = el(txn, parent, "paragraph", attrs);
    p.push_back(txn, XmlTextPrelim::new(text));
    p
}

fn probe_page() -> YDoc {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut txn = y.transact_mut();
    let t = &mut txn;
    para(
        t,
        &frag,
        &[
            ("blockId", json!("pprobe0001")),
            ("textAlign", json!("left;position:fixed;top:0")),
        ],
        "a",
    );
    let cols = el(t, &frag, "columns", &[("blockId", json!("cprobe0001"))]);
    let c1 = el(
        t,
        &cols,
        "column",
        &[("width", json!("calc(100%);background:url(javascript:x)"))],
    );
    para(t, &c1, &[], "b");
    let c2 = el(t, &cols, "column", &[("width", json!(50))]);
    para(t, &c2, &[], "b2");
    let code = el(
        t,
        &frag,
        "codeBlock",
        &[
            ("blockId", json!("kprobe0001")),
            ("language", json!("js\" onload=\"alert(1)")),
        ],
    );
    code.push_back(t, XmlTextPrelim::new("x"));
    let panel = el(
        t,
        &frag,
        "panel",
        &[
            ("blockId", json!("nprobe0001")),
            ("kind", json!("info\" onmouseover=\"alert(1)")),
        ],
    );
    para(t, &panel, &[], "c");
    let table = el(t, &frag, "table", &[("blockId", json!("tprobe0001"))]);
    let row = el(t, &table, "tableRow", &[]);
    let spans = [
        ("colspan", json!(99_999_999)),
        ("rowspan", json!(70_000)),
        ("colwidth", json!([99_999])),
    ];
    let cell = el(t, &row, "tableCell", &spans);
    para(t, &cell, &[], "d");
    let img = [
        ("blockId", json!("iprobe0001")),
        ("width", json!("999px;position:fixed")),
        ("naturalWidth", json!(99_999)),
    ];
    el(t, &frag, "image", &img);
    let c = el(
        t,
        &frag,
        "constructor",
        &[
            ("blockId", json!("uprobe0001")),
            ("style", json!("position:fixed")),
        ],
    );
    para(t, &c, &[], "hidden one");
    el(t, &frag, "__proto__", &[("blockId", json!("uprobe0002"))]);
    let p = para(t, &frag, &[("blockId", json!("pprobe0002"))], "e ");
    el(t, &p, "__proto__", &[("class", json!("evil"))]);
    drop(txn);
    y
}

const PAYLOAD: &[&str] = &[
    "position",
    "javascript",
    "onload",
    "onmouseover",
    "calc(",
    "99999999",
    "constructor",
    "__proto__",
    "hidden one",
];

#[test]
fn reviewer_probe_is_reset_counted_and_never_rendered() {
    let y = probe_page();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    let txn = y.transact();
    let read = read_full(&txn, &frag);
    let attr = |id: &str, k: &str| {
        read.doc
            .find_block(id)
            .and_then(|b| b.attrs.get(k).cloned())
    };
    assert_eq!(attr("pprobe0001", "textAlign"), Some(json!(null)));
    assert_eq!(attr("kprobe0001", "language"), Some(json!(null)));
    assert_eq!(attr("nprobe0001", "kind"), Some(json!("info")));
    assert_eq!(
        (
            attr("iprobe0001", "width"),
            attr("iprobe0001", "naturalWidth")
        ),
        (Some(json!(null)), Some(json!(20000)))
    );
    let cell = &read
        .doc
        .find_block("tprobe0001")
        .map_or_default(|t| t.content[0].content[0].attrs.clone());
    assert_eq!(
        (&cell["colspan"], &cell["rowspan"], &cell["colwidth"]),
        (&json!(1000), &json!(65534), &json!(null))
    );
    let col = read
        .doc
        .find_block("cprobe0001")
        .map(|c| c.content[0].attrs["width"].clone());
    assert_eq!(col, Some(json!(null)));
    let d = &read.damage;
    assert_eq!(
        (d.attrs_reset, d.nul_removed, d.elements, d.unknown.len()),
        (9, 0, 3, 3),
        "{d:?}"
    );
    let reasons = [
        ("pprobe0001", "attr `textAlign` reset"),
        ("cprobe0001", "attr `width` reset"),
        ("kprobe0001", "attr `language` reset"),
        ("nprobe0001", "attr `kind` reset"),
        ("tprobe0001", "attr `colspan` clamped"),
        ("iprobe0001", "attr `width` reset"),
    ];
    for (id, why) in reasons {
        assert_eq!(
            d.attr_fixes.get(id).map(String::as_str),
            Some(why),
            "{id}: {d:?}"
        );
        assert!(
            !d.lossy.contains_key(id),
            "{id}: a fixed attr is no holder (writes diff against the read)"
        );
    }
    assert_eq!(
        d.lossy.get("pprobe0002").map(String::as_str),
        Some("unknown `__proto__` element"),
        "{d:?}"
    );
    assert!(validate(read.doc.to_json()).is_ok_and(|v| v == read.doc));
    let opts = HtmlOpts {
        anchors: true,
        standalone: false,
        ..HtmlOpts::default()
    };
    let outputs = [
        to_html(&read.doc, &opts),
        render_html(&txn, &frag, &opts),
        render_markdown(&txn, &frag, &MarkdownOpts::default()),
    ];
    for out in outputs {
        let hit = PAYLOAD.iter().find(|p| out.contains(**p));
        assert!(hit.is_none(), "{hit:?} reached the output:\n{out}");
    }
}

/// A page whose only damage is a fixed attr: the raw CSS stays stored in Yjs, the read shows the fixed value.
fn fixed_page(css: &str) -> (YDoc, yrs::XmlFragmentRef, XmlElementRef) {
    let y = YDoc::new();
    let frag = y.get_or_insert_xml_fragment(FRAGMENT);
    let p = {
        let mut txn = y.transact_mut();
        let p = para(
            &mut txn,
            &frag,
            &[("blockId", json!("pfixed0001")), ("textAlign", json!(css))],
            "hello",
        );
        para(
            &mut txn,
            &frag,
            &[("blockId", json!("pother0001"))],
            "other",
        );
        p
    };
    (y, frag, p)
}

const CSS: &str = "left; position: fixed; background-image: url(https://evil.example/x)";

fn ops(v: Value) -> Vec<BlockOp> {
    serde_json::from_value(v).unwrap_or_else(|e| panic!("{e}"))
}

/// A fixed attr is report-only: the read is not cut, holds no lossy/unreadable/unknown content, and every block op
/// on that block succeeds (`replace_text` keeps the raw value stored; nothing renders it).
#[test]
fn a_block_with_a_fixed_attr_stays_editable() {
    let (y, frag, p) = fixed_page(CSS);
    let read = read_full(&y.transact(), &frag);
    assert!(
        !read.was_cut() && read.damage.lossy.is_empty() && read.damage.unreadable.is_empty(),
        "{:?}",
        read.damage
    );
    assert!(
        read.damage.unknown.is_empty() && read.damage.attr_fixes.contains_key("pfixed0001"),
        "{:?}",
        read.damage
    );
    let edit = json!([{"op": "replace_text", "block_id": "pfixed0001", "find": "hello", "replace": "bye"}]);
    apply_ops(&mut y.transact_mut(), &frag, &ops(edit))
        .unwrap_or_else(|e| panic!("a fixed attr must not block: {e}"));
    let txn = y.transact();
    assert_eq!(read_full(&txn, &frag).doc.blocks()[0].plain_text(), "bye");
    assert_eq!(
        p.get_attribute(&txn, "textAlign")
            .map(|v| v.to_string(&txn)),
        Some(CSS.to_string()),
        "kept as stored"
    );
    let html = render_html(&txn, &frag, &HtmlOpts::default());
    assert!(
        !html.contains("position") && !html.contains("url("),
        "{html}"
    );
    drop(txn);
    for batch in [
        json!([{"op": "set_attrs", "block_id": "pfixed0001", "attrs": {"indent": 1}}]),
        json!([{"op": "insert_after", "block_id": "pfixed0001", "markdown": "next to it"}]),
        json!([{"op": "replace", "block_id": "pfixed0001", "markdown": "replaced"}]),
        json!([{"op": "delete", "block_id": "pfixed0001"}]),
    ] {
        let (y, frag, _) = fixed_page(CSS);
        apply_ops(&mut y.transact_mut(), &frag, &ops(batch.clone()))
            .unwrap_or_else(|e| panic!("{batch}: {e}"));
    }
}

/// Copies into a new document (copy, template, restore-as-new, export) take the read: the fixed value, never the
/// raw one, in the JSON, in a new page's Yjs, and in every format.
#[test]
fn a_copy_carries_the_fixed_value_never_the_raw_one() {
    let (y, frag, _) = fixed_page(CSS);
    let read = read_full(&y.transact(), &frag);
    let json = read.doc.to_json().to_string();
    assert!(
        !json.contains("position") && !json.contains("evil"),
        "{json}"
    );
    let copy = YDoc::new();
    let cfrag = copy.get_or_insert_xml_fragment(FRAGMENT);
    omz_docmodel::write_y(&mut copy.transact_mut(), &cfrag, &read.doc);
    let txn = copy.transact();
    let state = format!("{:?}", read_full(&txn, &cfrag).doc.to_json());
    assert!(!state.contains("position"), "{state}");
    let raw = String::from_utf8_lossy(&yrs::ReadTxn::encode_state_as_update_v1(
        &txn,
        &yrs::StateVector::default(),
    ))
    .to_string();
    assert!(
        !raw.contains("position: fixed") && !raw.contains("evil.example"),
        "the raw value never reaches a copy"
    );
    let md = omz_docmodel::to_markdown(&read.doc);
    let html = to_html(&read.doc, &HtmlOpts::default());
    assert!(
        !md.contains("position") && !html.contains("position"),
        "{md}\n{html}"
    );
}
