//! Rule 1 repros: a whole-document write keeps a block holding unread content in place, reduced to it; block ops
//! refuse to retype, move or drop one (`unread_content`), `delete` removes it; saving the read changes nothing.
#![expect(
    clippy::needless_pass_by_value,
    reason = "test helpers take owned fixtures for brevity"
)]
#![expect(
    clippy::panic_in_result_fn,
    reason = "proptest bodies return Result and assert inside"
)]
use super::harness::{diff, item_of, items};
use super::regress::{load, p, tags};
use super::unread::{md, page};
use omz_docmodel::{
    BlockOp, Doc, FRAGMENT, OpError, apply_ops, from_markdown_onto, read_full, read_y, validate,
    write_y,
};
use serde_json::{Value, json};
use std::env;
use yrs::types::xml::{XmlFragment, XmlOut};
use yrs::{
    Doc as YDoc, ReadTxn, StateVector, Transact, Xml, XmlElementPrelim, XmlElementRef,
    XmlFragmentRef,
};

/// The full state: state vector and encoded update.
fn state(y: &YDoc) -> (StateVector, Vec<u8>) {
    let txn = y.transact();
    (
        txn.state_vector(),
        txn.encode_state_as_update_v1(&StateVector::default()),
    )
}

/// Writing the read back, as JSON and through markdown, leaves the Yjs state as it was, byte for byte.
pub(crate) fn identical(y: &YDoc, f: &XmlFragmentRef) -> Result<(), String> {
    let before = state(y);
    let read = read_y(&y.transact(), f);
    write_y(&mut y.transact_mut(), f, &read);
    if state(y) != before {
        return Err("write_y(read_y) changed the Yjs state".into());
    }
    let back = from_markdown_onto(&read, &md(&read));
    write_y(&mut y.transact_mut(), f, &back);
    if state(y) != before {
        return Err(format!(
            "writing the markdown round trip changed the Yjs state\n{}",
            diff(&read, &back)
        ));
    }
    Ok(())
}

/// `identical` over a generated page with planted unread content.
pub(crate) fn saving_the_read(seed: u64) -> Result<(), String> {
    let pg = page(seed, 0x1dea)?;
    identical(&pg.y, &pg.f).map_err(|e| format!("seed {seed}: {e}"))
}

fn by_id<T: ReadTxn, F: XmlFragment>(txn: &T, parent: &F, id: &str) -> Option<XmlElementRef> {
    parent.children(txn).find_map(|c| {
        let XmlOut::Element(e) = c else { return None };
        let own = e
            .get_attribute(txn, "blockId")
            .is_some_and(|v| v.to_string(txn) == id);
        if own { Some(e) } else { by_id(txn, &e, id) }
    })
}

/// Inserts an unknown `tag` element at `at` in the block `host`; returns its Yjs item.
fn plant(y: &YDoc, f: &XmlFragmentRef, (host, at): (&str, u32), tag: &str) -> String {
    let found = by_id(&y.transact(), f, host);
    let el = found.unwrap_or_else(|| panic!("no block {host}"));
    let mut txn = y.transact_mut();
    let new = el.insert(&mut txn, at, XmlElementPrelim::empty(tag));
    new.insert_attribute(&mut txn, "blockId", format!("{tag}01"));
    item_of(&new)
}

fn alive(y: &YDoc, f: &XmlFragmentRef, item: &str) -> bool {
    fn walk<T: ReadTxn, F: XmlFragment>(txn: &T, p: &F, item: &str) -> bool {
        p.children(txn)
            .any(|c| matches!(c, XmlOut::Element(e) if item_of(&e) == item || walk(txn, &e, item)))
    }
    walk(&y.transact(), f, item)
}

fn quote(id: &str, kids: Vec<Value>) -> Value {
    json!({"type": "blockquote", "attrs": {"blockId": id}, "content": kids})
}

/// [p1 "one", quote q1 [p2 "two", futureBlock], p3 "three"]; returns the unknown block's item.
fn quoted() -> (YDoc, XmlFragmentRef, Doc, String) {
    let page = json!({"type": "doc", "content": [p("para000001", "one"), quote("quote00001", vec![p("para000002", "two")]), p("para000003", "three")]});
    let (y, f, doc) = load(page);
    let item = plant(&y, &f, ("quote00001", 1), "futureBlock");
    (y, f, doc, item)
}

fn write(y: &YDoc, f: &XmlFragmentRef, v: Value) -> Doc {
    let doc = validate(v).unwrap_or_else(|e| panic!("{e}"));
    write_y(&mut y.transact_mut(), f, &doc);
    doc
}

#[test]
fn a_whole_document_write_keeps_a_dropped_holder_reduced() {
    let (y, f, _, item) = quoted();
    let before = read_full(&y.transact(), &f);
    write(
        &y,
        &f,
        json!({"type": "doc", "content": [p("para000001", "one"), p("para000003", "three")]}),
    );
    assert!(
        alive(&y, &f, &item),
        "the unknown block was deleted with its blockquote"
    );
    let after = read_full(&y.transact(), &f);
    let q = after
        .doc
        .find_block("quote00001")
        .unwrap_or_else(|| panic!("the holder is gone"));
    assert_eq!(q.plain_text(), "", "its readable content went as written");
    assert!(after.doc.find_block("para000002").is_none());
    assert_eq!(
        after.damage.elements, before.damage.elements,
        "the unread content still counts"
    );
    assert_eq!(
        tags(&y, &f),
        ["paragraph", "blockquote", "futureBlock", "paragraph"]
    );
}

#[test]
fn markdown_that_leaves_a_holder_out_keeps_it_reduced() {
    let (y, f, doc, item) = quoted();
    let text = md(&doc);
    let cut: String = text
        .split("\n\n")
        .filter(|b| !b.contains("two") && !b.contains("quote00001"))
        .collect::<Vec<_>>()
        .join("\n\n");
    let next = from_markdown_onto(&doc, &cut);
    assert!(next.find_block("quote00001").is_none(), "{cut}");
    write_y(&mut y.transact_mut(), &f, &next);
    assert!(alive(&y, &f, &item));
    assert_eq!(
        read_y(&y.transact(), &f)
            .find_block("quote00001")
            .map(omz_docmodel::Node::plain_text)
            .as_deref(),
        Some("")
    );
}

#[test]
fn a_retyped_holder_stays_and_its_new_type_gets_a_fresh_id() {
    let (y, f, _, item) = quoted();
    let panel = json!({"type": "panel", "attrs": {"blockId": "quote00001", "kind": "info"}, "content": [p("para000002", "two")]});
    write(
        &y,
        &f,
        json!({"type": "doc", "content": [p("para000001", "one"), panel, p("para000003", "three")]}),
    );
    assert!(alive(&y, &f, &item));
    let after = read_y(&y.transact(), &f);
    assert!(validate(after.to_json()).is_ok());
    assert_eq!(
        after.find_block("quote00001").map(|b| b.kind.as_str()),
        Some("blockquote"),
        "the holder keeps its id"
    );
    let panel = after
        .blocks()
        .iter()
        .find(|b| b.kind == "panel")
        .unwrap_or_else(|| panic!("no panel"));
    assert_ne!(panel.block_id(), Some("quote00001"));
    assert_eq!(panel.plain_text(), "two");
}

#[test]
fn a_holder_moved_into_another_block_stays_where_it_was() {
    let (y, f, _) = load(
        json!({"type": "doc", "content": [p("para000001", "one"), quote("quote00001", vec![p("para000002", "two")])]}),
    );
    let chip = plant(&y, &f, ("para000001", 1), "futureChip");
    let moved = quote(
        "quote00001",
        vec![p("para000002", "two"), p("para000001", "one")],
    );
    write(&y, &f, json!({"type": "doc", "content": [moved]}));
    assert!(
        alive(&y, &f, &chip),
        "the unknown inline element went with a moved paragraph"
    );
    let after = read_y(&y.transact(), &f);
    assert_eq!(
        after.blocks()[0].block_id(),
        Some("para000001"),
        "the holder stays first, reduced"
    );
    assert_eq!(after.blocks()[0].plain_text(), "");
    let copy = &after.blocks()[1].content[1];
    assert_eq!(
        (
            copy.plain_text().as_str(),
            copy.block_id() == Some("para000001")
        ),
        ("one", false)
    );
}

fn list3() -> (YDoc, XmlFragmentRef, String) {
    let item = |n: u32| json!({"type": "listItem", "attrs": {"blockId": format!("item00000{n}")}, "content": [p(&format!("para00000{n}"), &format!("item {n}"))]});
    let (y, f, _) = load(
        json!({"type": "doc", "content": [{"type": "bulletList", "attrs": {"blockId": "list000001"}, "content": [item(1), item(2), item(3)]}]}),
    );
    let fut = plant(&y, &f, ("item000002", 1), "futureBlock");
    (y, f, fut)
}

#[test]
fn reordering_items_keeps_the_holder_and_moves_the_others() {
    let (y, f, fut) = list3();
    let held = items(&y, &f).get("item000002").cloned();
    let mut v = read_y(&y.transact(), &f).to_json();
    v["content"][0]["content"]
        .as_array_mut()
        .into_iter()
        .for_each(|items| items.reverse());
    let doc = write(&y, &f, v);
    assert!(alive(&y, &f, &fut));
    assert_eq!(
        items(&y, &f).get("item000002"),
        held.as_ref(),
        "the holder kept its Yjs element"
    );
    assert_eq!(read_y(&y.transact(), &f), doc, "nothing had to be reduced");
}

fn ops(y: &YDoc, f: &XmlFragmentRef, v: Value) -> Result<omz_docmodel::Applied, OpError> {
    let ops: Vec<BlockOp> = serde_json::from_value(v).unwrap_or_else(|e| panic!("{e}"));
    apply_ops(&mut y.transact_mut(), f, &ops)
}

fn refused(y: &YDoc, f: &XmlFragmentRef, v: Value, holder: &str) {
    let before = state(y);
    match ops(y, f, v.clone()) {
        Err(e @ OpError::UnreadContent { .. }) => {
            let wire = serde_json::to_value(&e).unwrap_or_default();
            assert_eq!(
                (wire["code"].as_str(), wire["block_id"].as_str()),
                (Some("unread_content"), Some(holder))
            );
            assert_eq!(e.hint(), "delete it by id or leave it in place");
        }
        other => panic!("{v}: {other:?}"),
    }
    assert!(state(y) == before, "a refused batch wrote");
}

#[test]
fn ops_refuse_to_retype_move_drop_or_reorder_a_holder() {
    let (y, f, _, _) = quoted();
    let panel =
        json!({"type": "panel", "attrs": {"kind": "info"}, "content": [p("newpara001", "x")]});
    refused(
        &y,
        &f,
        json!([{"op": "replace", "block_id": "quote00001", "blocks": [panel]}]),
        "quote00001",
    );
    let other = quote("quote00099", vec![p("newpara001", "x")]);
    refused(
        &y,
        &f,
        json!([{"op": "replace", "block_id": "quote00001", "blocks": [other]}]),
        "quote00001",
    );
    let (y, f, _) = list3();
    plant(&y, &f, ("item000003", 1), "futureBlock");
    let doc = read_y(&y.transact(), &f).to_json();
    let mut rev = doc["content"][0].clone();
    rev["content"]
        .as_array_mut()
        .into_iter()
        .for_each(|items| items.reverse());
    refused(
        &y,
        &f,
        json!([{"op": "replace", "block_id": "list000001", "blocks": [rev]}]),
        "item000003",
    );
    let mut short = doc["content"][0].clone();
    let moved = short["content"]
        .as_array_mut()
        .map_or_default(|items| items.remove(1));
    let elsewhere = json!({"type": "bulletList", "content": [moved]});
    let batch = json!([{"op": "replace", "block_id": "list000001", "blocks": [short.clone()]},
        {"op": "insert_after", "block_id": "list000001", "blocks": [elsewhere]}]);
    refused(&y, &f, batch, "item000002");
    refused(
        &y,
        &f,
        json!([{"op": "replace", "block_id": "list000001", "blocks": [short]}]),
        "item000002",
    );
}

#[test]
fn ops_keep_unread_content_on_replace_and_remove_it_on_delete() {
    let (y, f, _, item) = quoted();
    ops(
        &y,
        &f,
        json!([{"op": "replace", "block_id": "quote00001", "markdown": "> new words"}]),
    )
    .unwrap_or_else(|e| panic!("a same-type replace is allowed: {e}"));
    assert!(alive(&y, &f, &item), "a replace keeps the unread element");
    let q = read_y(&y.transact(), &f)
        .find_block("quote00001")
        .map(omz_docmodel::Node::plain_text);
    assert_eq!(q.as_deref(), Some("new words"));
    ops(&y, &f, json!([{"op": "delete", "block_id": "quote00001"}]))
        .unwrap_or_else(|e| panic!("{e}"));
    assert!(
        !alive(&y, &f, &item),
        "delete by id removes the block with everything inside"
    );
    let (y, f, fut) = list3();
    let held = items(&y, &f).get("item000002").cloned();
    let doc = read_y(&y.transact(), &f).to_json();
    let mut rev = doc["content"][0].clone();
    rev["content"]
        .as_array_mut()
        .into_iter()
        .for_each(|items| items.reverse());
    ops(
        &y,
        &f,
        json!([{"op": "replace", "block_id": "list000001", "blocks": [rev]}]),
    )
    .unwrap_or_else(|e| panic!("one holder among readable items may stay put: {e}"));
    assert!(alive(&y, &f, &fut));
    assert_eq!(items(&y, &f).get("item000002"), held.as_ref());
}

fn bare_page(
    build: impl FnOnce(&mut yrs::TransactionMut<'_>, &XmlFragmentRef),
) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    build(&mut y.transact_mut(), &f);
    (y, f)
}

fn element<F: XmlFragment>(
    txn: &mut yrs::TransactionMut<'_>,
    parent: &F,
    tag: &str,
    id: &str,
) -> XmlElementRef {
    let el = parent.push_back(txn, XmlElementPrelim::empty(tag));
    el.insert_attribute(txn, "blockId", id.to_string());
    el
}

/// Replays one structural case with the documents dumped: `EBH_SEED=<seed> EBH_EDIT=<edit>`.
#[test]
fn debug_seed() {
    if let Ok(seed) = env::var("EBH_SEED") {
        let edit = env::var("EBH_EDIT")
            .ok()
            .and_then(|e| e.parse().ok())
            .unwrap_or(1);
        super::restructure::run(seed.parse().unwrap_or(0), edit).unwrap_or_else(|e| panic!("{e}"));
    }
}

#[test]
fn saving_the_read_of_an_all_unread_page_changes_nothing() {
    let pages: Vec<(&str, (YDoc, XmlFragmentRef))> = vec![
        (
            "unknown blocks",
            bare_page(|t, f| {
                element(t, f, "futureBlock", "future0001");
                element(t, f, "futureChart", "future0002");
            }),
        ),
        (
            "unreadable link cards",
            bare_page(|t, f| {
                element(t, f, "linkCard", "lcbad00001");
            }),
        ),
        (
            "a list of unknown blocks",
            bare_page(|t, f| {
                let l = element(t, f, "bulletList", "list000001");
                element(t, &l, "futureBlock", "future0001");
            }),
        ),
        (
            "too deep",
            bare_page(|t, f| {
                let mut q = element(t, f, "blockquote", "quote00000");
                for i in 1..60 {
                    q = element(t, &q, "blockquote", &format!("quote{i:05}"));
                }
            }),
        ),
    ];
    for (name, (y, f)) in pages {
        assert!(
            validate(read_y(&y.transact(), &f).to_json()).is_ok(),
            "{name}"
        );
        identical(&y, &f).unwrap_or_else(|e| panic!("{name}: {e}"));
    }
}

#[test]
fn saving_the_read_of_a_page_whose_first_block_is_past_max_text_changes_nothing() {
    let big = "y".repeat(omz_docmodel::MAX_TEXT + 1);
    let (y, f) = bare_page(|t, f| {
        let p = element(t, f, "paragraph", "bigpara001");
        p.push_back(t, yrs::XmlTextPrelim::new(big.as_str()));
        element(t, f, "paragraph", "after00001");
    });
    let read = read_full(&y.transact(), &f);
    assert!(
        read.doc.find_block("bigpara001").is_none(),
        "the read is a filler page"
    );
    identical(&y, &f).unwrap_or_else(|e| panic!("{e}"));
}

// Seed 3822835358718111228 (soak of 50c246ea): a JSON write of the ops' result put a paragraph past MAX_DEPTH.
#[test]
fn soak_seed_3822835358718111228_writes_nothing_past_max_depth() {
    super::unread::run(3_822_835_358_718_111_228, 1).unwrap_or_else(|e| panic!("{e}"));
}
