//! Review-1 repros for ids held by unread elements (finding 9): a new block never takes one, and the ids
//! `apply_ops` reports are the ids the blocks read back with.
use super::regress::p;
use omz_docmodel::{BlockOp, FRAGMENT, apply_ops, read_full, read_y, write_y};
use serde_json::json;
use yrs::types::xml::XmlFragment;
use yrs::{Doc as YDoc, Transact, Xml, XmlElementPrelim, XmlFragmentRef, XmlTextPrelim};

/// [linkCard without url (unreadable, id lcbad00001), paragraph p1aaaaaaaa].
fn damaged() -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    {
        let mut t = y.transact_mut();
        let lc = f.push_back(&mut t, XmlElementPrelim::empty("linkCard"));
        lc.insert_attribute(&mut t, "blockId", "lcbad00001");
        let para = f.push_back(&mut t, XmlElementPrelim::empty("paragraph"));
        para.insert_attribute(&mut t, "blockId", "p1aaaaaaaa");
        para.push_back(&mut t, XmlTextPrelim::new("first"));
    }
    (y, f)
}

#[test]
fn r9_an_inserted_block_never_takes_an_unread_blocks_id() {
    let (y, f) = damaged();
    let ops: Vec<BlockOp> =
        serde_json::from_value(json!([{"op": "append", "blocks": [p("lcbad00001", "mine")]}]))
            .unwrap_or_else(|e| panic!("{e}"));
    let a = apply_ops(&mut y.transact_mut(), &f, &ops).unwrap_or_else(|e| panic!("{e}"));
    assert_ne!(a.block_ids[0], "lcbad00001");
    let read = read_full(&y.transact(), &f);
    assert!(
        read.damage.unreadable.contains_key("lcbad00001"),
        "the link card keeps its id"
    );
    assert_eq!(
        read.doc
            .find_block(&a.block_ids[0])
            .map(omz_docmodel::Node::plain_text)
            .as_deref(),
        Some("mine")
    );
    let next: Vec<BlockOp> = serde_json::from_value(
        json!([{"op": "replace_text", "block_id": a.block_ids[0], "find": "mine", "replace": "MINE"}]),
    )
    .unwrap_or_else(|e| panic!("{e}"));
    apply_ops(&mut y.transact_mut(), &f, &next)
        .unwrap_or_else(|e| panic!("the reported id addresses the block: {e}"));
}

#[test]
fn r8_a_written_block_with_an_unread_blocks_id_gets_a_fresh_one() {
    let (y, f) = damaged();
    let read = read_full(&y.transact(), &f);
    let mut v = read.doc.to_json();
    if let Some(blocks) = v["content"].as_array_mut() {
        blocks.push(p("lcbad00001", "new paragraph"));
    }
    let next = omz_docmodel::validate(v).unwrap_or_else(|e| panic!("{e}"));
    write_y(&mut y.transact_mut(), &f, &next);
    let back = read_full(&y.transact(), &f);
    assert!(
        back.damage.unreadable.contains_key("lcbad00001"),
        "the unread link card keeps its id"
    );
    let new_id = back
        .doc
        .blocks()
        .iter()
        .find(|b| b.plain_text() == "new paragraph")
        .and_then(|b| b.block_id());
    assert!(new_id.is_some_and(|id| id != "lcbad00001"));
    assert_eq!(
        read_y(&y.transact(), &f),
        back.doc,
        "the fresh id is stored: re-reads are stable"
    );
}
