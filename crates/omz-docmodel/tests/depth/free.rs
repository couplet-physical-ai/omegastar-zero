//! A cut is never silent (`repair_full`, `Damage.cut`) and freeing deep input never recurses in the crate.
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
use super::{DEEP, assert_bounded, chain, depth, nested_any, para, small};
use omz_docmodel::{FRAGMENT, Node, read_full, render_page, repair, repair_full};
use serde_json::{Map, json};
use std::collections::HashMap;
use std::mem;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{Doc as YDoc, In, Text, Transact, Xml, XmlFragmentRef};

/// A `doc` holding `levels` nested blockquotes (block ids `lvl<i>` from the top) around a "deep" paragraph.
fn deep_node(levels: usize) -> Node {
    let mut n = Node::element(
        "paragraph",
        Map::new(),
        vec![Node::text("deep", Vec::new())],
    );
    for i in (0..levels).rev() {
        let attrs = Map::from_iter([("blockId".to_string(), json!(format!("lvl{i:07}")))]);
        n = Node::element("blockquote", attrs, vec![n]);
    }
    Node::element("doc", Map::new(), vec![n])
}

#[test]
fn repair_cut_is_reported_as_cut() {
    small(|| {
        let full = repair_full(deep_node(DEEP));
        assert!(full.was_cut());
        assert_eq!(
            full.damage.cut.as_deref(),
            Some("lvl0000096"),
            "the first node past 97 levels (doc = 1)"
        );
        assert_bounded("repair_full", &full.doc);
        assert_eq!(
            depth(full.doc.root()),
            depth(repair(deep_node(DEEP)).root())
        );
    });
}

#[test]
fn a_read_whose_repair_cut_nothing_has_no_cut() {
    small(|| {
        let full = repair_full(deep_node(40));
        assert_eq!(full.damage.cut, None);
        let (y, f, _) = chain(DEEP, &["blockquote"]);
        let read = read_full(&y.transact(), &f);
        assert_eq!(
            read.damage.cut, None,
            "the reader stops at MAX_DEPTH: nothing reaches the repair cut"
        );
        assert!(
            !read.damage.unreadable.is_empty(),
            "the deep part is reported as unreadable instead"
        );
        assert!(!render_page(&y.transact(), &f).was_cut());
    });
}

/// "top", then a paragraph whose attr `x` and whose text formatting (`bold`) each hold `n` nested arrays.
fn valued(n: usize) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut t = y.transact_mut();
    para(&mut t, &f, "toppara001", "top");
    let p = para(&mut t, &f, "valuedpara", "v");
    p.insert_attribute(&mut t, "x", In::Any(nested_any(n)));
    if let Some(XmlOut::Text(xt)) = p.first_child() {
        xt.insert_with_attributes(
            &mut t,
            1,
            "w",
            HashMap::from([("bold".into(), nested_any(n))]),
        );
    }
    drop(t);
    (y, f)
}

#[test]
fn values_nested_129_in_an_attr_and_a_format_read_and_drop() {
    small(|| {
        let (y, f) = valued(129);
        let read = read_full(&y.transact(), &f);
        let p = &read.doc.blocks()[1];
        assert_eq!(p.plain_text(), "vw");
        assert!(
            !p.attrs.contains_key("x")
                && p.content
                    .iter()
                    .all(|c| c.marks.iter().all(|m| m.attrs.is_empty()))
        );
        drop(read);
        drop(y);
    });
}

#[test]
fn a_10000_nested_attr_value_reads_and_its_read_drops() {
    small(|| {
        let (y, f) = valued(DEEP);
        let read = read_full(&y.transact(), &f);
        assert_eq!(read.doc.blocks()[1].plain_text(), "vw");
        drop(read);
        // yrs frees such a value with its own recursive drop (the server's rooms refuse it at 128): leaked here.
        mem::forget(y);
    });
}
