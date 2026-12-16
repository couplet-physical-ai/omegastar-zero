// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! The limits at their edges: the server's room limit (64 Yjs levels, values nested 128 arrays/maps: every block of
//! such a page deletes by id on a 1 MiB stack), the crate's delete limit (128 levels, 256 nested), and far past both.
#![expect(
    clippy::many_single_char_names,
    reason = "short names in generated test cases"
)]
#![expect(
    clippy::panic_in_result_fn,
    reason = "proptest bodies return Result and assert inside"
)]
use super::{DEEP, chain, nested_any, para, small, yjs_levels};
use omz_docmodel::{
    BlockOp, FRAGMENT, OpError, apply_ops, ensure_block_ids, read_full, read_y, render_page,
    validate, write_y,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::mem;
use yrs::types::xml::XmlFragment;
use yrs::types::xml::XmlOut;
use yrs::{Doc as YDoc, In, Map, MapPrelim, ReadTxn, Text, Transact, Xml, XmlFragmentRef};

fn delete(y: &YDoc, f: &XmlFragmentRef, id: &str) -> Result<(), OpError> {
    let ops: Vec<BlockOp> = serde_json::from_value(json!([{"op": "delete", "block_id": id}]))
        .unwrap_or_else(|e| panic!("{e}"));
    apply_ops(&mut y.transact_mut(), f, &ops).map(|_| ())
}

/// The read and the read written back: no change.
fn round_trip(y: &YDoc, f: &XmlFragmentRef) {
    let read = read_full(&y.transact(), f);
    let _page = render_page(&y.transact(), f);
    let sv = y.transact().state_vector();
    write_y(&mut y.transact_mut(), f, &read.doc);
    assert_eq!(y.transact().state_vector(), sv);
}

/// A top-level quote whose subtree spans `levels` Yjs levels (quotes, then a paragraph and its text run).
fn quote_page(levels: usize) -> (YDoc, XmlFragmentRef) {
    let (y, f, _) = chain(levels - 2, &["blockquote"]);
    assert_eq!(yjs_levels(&y.transact(), &f), levels);
    (y, f)
}

#[test]
fn room_limit_pages_delete_every_block_by_id() {
    for levels in [64, 65] {
        small(move || {
            let (y, f) = quote_page(levels);
            round_trip(&y, &f);
            delete(&y, &f, "lvl0000000").unwrap_or_else(|e| panic!("{levels} levels: {e}"));
            assert_eq!(read_y(&y.transact(), &f).blocks().len(), 1);
            assert_eq!(yjs_levels(&y.transact(), &f), 2);
        });
    }
}

#[test]
fn the_delete_limit_is_128_levels() {
    small(|| {
        let (y, f) = quote_page(128);
        delete(&y, &f, "lvl0000000").unwrap_or_else(|e| panic!("128 levels: {e}"));
        let (y, f) = quote_page(129);
        let before = y.transact().state_vector();
        match delete(&y, &f, "lvl0000000") {
            Err(
                e @ OpError::TooDeep {
                    index: 0,
                    limit: 128,
                    ..
                },
            ) => assert!(e.hint().contains("editor")),
            other => panic!("129 levels: {other:?}"),
        }
        assert_eq!(y.transact().state_vector(), before, "nothing written");
        assert_eq!(yjs_levels(&y.transact(), &f), 129);
    });
}

/// "top", then a paragraph `valued` whose attribute `x` holds `n` nested arrays.
fn valued(n: usize) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut t = y.transact_mut();
    para(&mut t, &f, "toppara001", "top");
    let p = para(&mut t, &f, "valuedpara", "v");
    p.insert_attribute(&mut t, "x", In::Any(nested_any(n)));
    drop(t);
    (y, f)
}

#[test]
fn values_nested_to_the_room_limit_delete_and_past_the_crate_limit_stay() {
    for n in [128, 129, 256] {
        small(move || {
            let (y, f) = valued(n);
            round_trip(&y, &f);
            delete(&y, &f, "valuedpara").unwrap_or_else(|e| panic!("{n} nested: {e}"));
        });
    }
    small(|| {
        let (y, f) = valued(257);
        assert!(matches!(
            delete(&y, &f, "valuedpara"),
            Err(OpError::TooDeep { .. })
        ));
    });
}

/// "top", a paragraph with a 10 000-nested attribute value and formatting (never edited: see README Limits), and
/// one whose `blockId` is a 10 000-deep shared map. yrs drops such values recursively: the page is leaked.
fn hostile_values() -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut t = y.transact_mut();
    para(&mut t, &f, "toppara001", "top");
    let p = para(&mut t, &f, "valuedpara", "v");
    p.insert_attribute(&mut t, "x", In::Any(nested_any(DEEP)));
    if let Some(XmlOut::Text(xt)) = p.first_child() {
        let attrs = HashMap::from([("bold".into(), nested_any(DEEP))]);
        xt.insert_with_attributes(&mut t, 1, "w", attrs);
    }
    let q = para(&mut t, &f, "unused0001", "m");
    let mut m = q.insert_attribute(&mut t, "blockId", MapPrelim::default());
    for _ in 0..DEEP {
        m = m.insert(&mut t, "k", MapPrelim::default());
    }
    drop(t);
    (y, f)
}

#[test]
fn values_10000_deep_read_and_are_never_deleted_or_overwritten() {
    small(|| {
        let (y, f) = hostile_values();
        let read = read_full(&y.transact(), &f);
        assert_eq!(read.doc.blocks().len(), 3);
        let derived = read.doc.blocks()[2].block_id().map_or_default(String::from);
        assert!(ensure_block_ids(&mut y.transact_mut(), &f) <= 1);
        let mut j: Value = read.doc.to_json();
        j["content"][2]["content"] = json!([{"type": "text", "text": "edited"}]);
        write_y(
            &mut y.transact_mut(),
            &f,
            &validate(j).unwrap_or_else(|e| panic!("{e}")),
        );
        assert_eq!(read_y(&y.transact(), &f).blocks()[2].plain_text(), "edited");
        assert!(matches!(
            delete(&y, &f, "valuedpara"),
            Err(OpError::TooDeep { .. })
        ));
        assert!(matches!(
            delete(&y, &f, &derived),
            Err(OpError::TooDeep { .. })
        ));
        mem::forget(y);
    });
}
