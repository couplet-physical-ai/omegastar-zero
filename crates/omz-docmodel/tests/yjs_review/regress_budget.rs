// nollm-ignore-file: verbatim Folio port, core 1aa006b
//! Pages past `MAX_NODES` or `MAX_TEXT`: `read_y` stops at one element, every write stops at the same one, so what
//! lies past it is never deleted, moved or rewritten, and the read always validates.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#![expect(
    clippy::cast_possible_truncation,
    reason = "test arithmetic on small generated sizes"
)]
use super::harness::item_of;
use super::regress::op;
use omz_docmodel::{
    FRAGMENT, MAX_NODES, MAX_TEXT, Node, apply_ops, read_full, read_y, repair, validate, write_y,
};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::env;
use std::iter;
use std::sync::Arc;
use std::time::Instant;
use yrs::types::xml::{XmlDeltaPrelim, XmlFragment, XmlIn, XmlOut};
use yrs::types::{Attrs, Delta};
use yrs::{Any, Doc as YDoc, GetString, In, ReadTxn, Transact, XmlElementPrelim, XmlFragmentRef};

fn id(v: String) -> Map<String, Value> {
    Map::from_iter([("blockId".to_string(), Value::String(v))])
}

fn para(block: String, text: &str) -> Node {
    Node::element("paragraph", id(block), vec![Node::text(text, Vec::new())])
}

/// A Yjs element with a blockId, built in one insert.
fn yel(tag: &str, block: String, children: Vec<XmlIn>) -> XmlElementPrelim {
    let attributes = HashMap::from([(Arc::from("blockId"), block)]);
    XmlElementPrelim {
        tag: Arc::from(tag),
        attributes,
        children,
    }
}

/// A Yjs paragraph of text runs, each bold or plain (one document text node per run).
fn ypara(block: String, runs: Vec<(String, bool)>) -> XmlIn {
    let bold: Attrs = HashMap::from([(Arc::from("bold"), Any::Map(Arc::new(HashMap::new())))]);
    let delta = runs
        .into_iter()
        .map(|(t, b)| Delta::Inserted(In::Any(Any::from(t)), b.then(|| Box::new(bold.clone()))))
        .collect();
    XmlIn::Element(yel(
        "paragraph",
        block,
        vec![XmlIn::Text(XmlDeltaPrelim {
            attributes: HashMap::new(),
            delta,
        })],
    ))
}

/// "top text", a bullet list of `n` items (item `i` holds the runs `runs(i)`), then "tail", built straight in Yjs
/// (items inserted back to front at 0, so building is linear).
fn page(n: usize, runs: impl Fn(usize) -> Vec<(String, bool)>) -> (YDoc, XmlFragmentRef) {
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    let mut txn = y.transact_mut();
    let top = ypara("toppara001".into(), vec![("top text".into(), false)]);
    let list = XmlIn::Element(yel("bulletList", "list000001".into(), Vec::new()));
    let tail = ypara("tailpara01".into(), vec![("tail".into(), false)]);
    for (i, el) in [top, list, tail].into_iter().enumerate() {
        f.insert(&mut txn, i as u32, el);
    }
    let list = element_at(&txn, &f, 1);
    for i in (0..n).rev() {
        list.insert(
            &mut txn,
            0,
            yel(
                "listItem",
                format!("item{i:07}"),
                vec![ypara(format!("para{i:07}"), runs(i))],
            ),
        );
    }
    drop(txn);
    (y, f)
}

fn element_at<F: XmlFragment, T: ReadTxn>(txn: &T, parent: &F, i: u32) -> yrs::XmlElementRef {
    match parent.get(txn, i) {
        Some(XmlOut::Element(e)) => e,
        other => panic!("no element at {i}: {other:?}"),
    }
}

/// Yjs item → content of every list item the read left out, and of the tail paragraph after the list.
fn unread(y: &YDoc, f: &XmlFragmentRef, read_items: usize) -> HashMap<String, String> {
    let txn = y.transact();
    let list = element_at(&txn, f, 1);
    let mut out: HashMap<String, String> = list
        .children(&txn)
        .skip(read_items)
        .filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some((item_of(&e), e.get_string(&txn)))
            } else {
                None
            }
        })
        .collect();
    let tail = element_at(&txn, f, 2);
    out.insert(item_of(&tail), tail.get_string(&txn));
    out
}

/// Every element in `kept` is still in the page (at the top or one level down) with the same content.
fn assert_kept(y: &YDoc, f: &XmlFragmentRef, kept: &HashMap<String, String>, step: &str) {
    let txn = y.transact();
    let mut live: HashMap<String, yrs::XmlElementRef> = HashMap::new();
    for top in f.children(&txn) {
        let XmlOut::Element(e) = top else { continue };
        for c in e.children(&txn) {
            if let XmlOut::Element(k) = c {
                live.insert(item_of(&k), k);
            }
        }
        live.insert(item_of(&e), e);
    }
    for (item, text) in kept {
        let got = live.get(item).map(|e| e.get_string(&txn));
        assert_eq!(
            got.as_ref(),
            Some(text),
            "{step}: unread element {item} was deleted or rewritten"
        );
    }
}

/// The read validates; returns how many list items it shows.
fn read_items(y: &YDoc, f: &XmlFragmentRef, step: &str) -> usize {
    let d = read_y(&y.transact(), f);
    validate(d.to_json()).unwrap_or_else(|e| panic!("{step}: the read does not validate: {e}"));
    d.find_block("list000001").map_or(0, |l| l.content.len())
}

fn ops(y: &YDoc, f: &XmlFragmentRef, v: Value) {
    let ops =
        serde_json::from_value::<Vec<omz_docmodel::BlockOp>>(v).unwrap_or_else(|e| panic!("{e}"));
    apply_ops(&mut y.transact_mut(), f, &ops).unwrap_or_else(|e| panic!("{e}"));
}

/// One batch editing a block before the cut list and the last item read in it, then a write of the read back.
fn edit_both_sides(y: &YDoc, f: &XmlFragmentRef, kept: &HashMap<String, String>, last: usize) {
    let in_list = format!("para{last:07}");
    ops(
        y,
        f,
        json!([{"op": "replace_text", "block_id": "toppara001", "find": "top", "replace": "TOP"},
            {"op": "replace_text", "block_id": in_list, "find": "item", "replace": "ITEM"}]),
    );
    assert_kept(y, f, kept, "ops before and inside the cut list");
    let sv = y.transact().state_vector();
    let read = read_y(&y.transact(), f);
    validate(read.to_json())
        .unwrap_or_else(|e| panic!("the read after the ops does not validate: {e}"));
    let text = |id: &str| read.find_block(id).map_or_default(Node::plain_text);
    assert_eq!(text("toppara001"), "TOP text");
    assert!(
        text(&in_list).starts_with(&format!("ITEM {last}")),
        "the edit in the cut list reads back"
    );
    write_y(&mut y.transact_mut(), f, &read);
    assert_eq!(
        y.transact().state_vector(),
        sv,
        "writing the read back changes nothing"
    );
}

/// Structural edits around the cut, each checked for what the read left out (the cut may move: more or less fits).
fn edit_around_the_cut(y: &YDoc, f: &XmlFragmentRef, kept: &HashMap<String, String>, last: usize) {
    let check = |step: &str| {
        read_items(y, f, step);
        assert_kept(y, f, kept, step);
    };
    let new_item = json!({"type": "listItem", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "new"}]}]});
    ops(
        y,
        f,
        json!([{"op": "delete", "block_id": "item0000001"},
            {"op": "insert_after", "block_id": "item0000005", "blocks": [new_item]}]),
    );
    check("delete and insert in the cut list");
    op(y, f, json!([{"op": "set_attrs", "block_id": format!("para{last:07}"), "attrs": {"textAlign": "center"}}]))
        .unwrap_or_else(|e| panic!("{e}"));
    check("set_attrs on the last item read");
    let mut next = read_y(&y.transact(), f).to_json();
    next["content"][1]["content"]
        .as_array_mut()
        .map(|items| items.remove(2));
    next["content"][0]["content"][0]["text"] = json!("rewritten top");
    let next = validate(next).unwrap_or_else(|e| panic!("{e}"));
    write_y(&mut y.transact_mut(), f, &next);
    check("whole-document write of an edited read");
}

/// Forty text runs, bold and plain in turn: 42 nodes per list item, so 250 000 nodes take few Yjs elements.
fn runs(i: usize) -> Vec<(String, bool)> {
    iter::once((format!("item {i} "), false))
        .chain((0..39).map(|k| (format!("w{k} "), k % 2 == 0)))
        .collect()
}

/// The whole edit set on the 250 000-node page only for a long run (`DOCMODEL_CASES` set): each step reads it again.
fn long_run() -> bool {
    env::var("DOCMODEL_CASES").is_ok()
}

#[test]
fn a_page_past_max_nodes_keeps_what_the_read_left_out() {
    let t = Instant::now();
    let (y, f) = page(MAX_NODES / 42 + 60, runs);
    let built = t.elapsed();
    let read = read_full(&y.transact(), &f);
    validate(read.doc.to_json()).unwrap_or_else(|e| panic!("the read does not validate: {e}"));
    let shown = read
        .doc
        .find_block("list000001")
        .map_or(0, |l| l.content.len());
    assert!(
        shown > 1000 && shown < MAX_NODES / 42 + 60,
        "the cut falls inside the list: {shown} items read"
    );
    let first_left = format!("item{shown:07}");
    assert!(
        read.damage
            .unreadable
            .get(&first_left)
            .is_some_and(|r| r.contains("page limits")),
        "{:?}",
        read.damage
    );
    assert!(
        read.was_cut() && read.damage.cut.as_deref() == Some(first_left.as_str()),
        "{:?}",
        read.damage.cut
    );
    let kept = unread(&y, &f, shown);
    edit_both_sides(&y, &f, &kept, shown - 1);
    if long_run() {
        edit_around_the_cut(&y, &f, &kept, shown - 1);
    }
    eprintln!(
        "max-nodes page: built in {built:?}, {shown} items read, checked in {:?}",
        t.elapsed()
    );
    super::accept_states(
        "budget-nodes",
        vec![("max_nodes".into(), super::state_case(&y))],
    );
}

#[test]
fn a_page_past_max_text_keeps_what_the_read_left_out() {
    let t = Instant::now();
    let filler = "x".repeat(64 << 10);
    let (y, f) = page(MAX_TEXT / (64 << 10) + 40, |i| {
        vec![(format!("item {i} {filler}"), false)]
    });
    let read = read_full(&y.transact(), &f);
    validate(read.doc.to_json()).unwrap_or_else(|e| panic!("the read does not validate: {e}"));
    let shown = read
        .doc
        .find_block("list000001")
        .map_or(0, |l| l.content.len());
    assert!(
        shown > 100 && shown < MAX_TEXT / (64 << 10),
        "the cut falls inside the list: {shown} items read"
    );
    assert!(
        read.damage
            .unreadable
            .contains_key(&format!("item{shown:07}")),
        "{:?}",
        read.damage
    );
    let kept = unread(&y, &f, shown);
    edit_both_sides(&y, &f, &kept, shown - 1);
    edit_around_the_cut(&y, &f, &kept, shown - 1);
    eprintln!(
        "max-text page: {shown} items read, all edits in {:?}",
        t.elapsed()
    );
    super::accept_states(
        "budget-text",
        vec![("max_text".into(), super::state_case(&y))],
    );
}

#[test]
fn one_block_past_max_text_reads_as_an_empty_page_and_stays() {
    let big = "y".repeat(MAX_TEXT + 1);
    let root = Node::element(
        "doc",
        Map::new(),
        vec![
            para("bigpara001".into(), &big),
            para("after00001".into(), "after"),
        ],
    );
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    write_y(&mut y.transact_mut(), &f, &repair(root));
    let read = read_full(&y.transact(), &f);
    validate(read.doc.to_json()).unwrap_or_else(|e| panic!("{e}"));
    assert!(
        read.doc.find_block("bigpara001").is_none() && read.doc.find_block("after00001").is_none()
    );
    assert!(
        read.damage.unreadable.contains_key("bigpara001"),
        "{:?}",
        read.damage
    );
    assert!(
        read.was_cut() && read.damage.cut.as_deref() == Some("bigpara001"),
        "flagged: {:?}",
        read.damage.cut
    );
    let kept: HashMap<String, String> = {
        let txn = y.transact();
        let tops = f.children(&txn).filter_map(|c| {
            if let XmlOut::Element(e) = c {
                Some(e)
            } else {
                None
            }
        });
        tops.map(|e| (item_of(&e), e.get_string(&txn))).collect()
    };
    let mut next = read.doc.to_json();
    next["content"][0]["content"] = json!([{"type": "text", "text": "typed into the empty page"}]);
    write_y(
        &mut y.transact_mut(),
        &f,
        &validate(next).unwrap_or_else(|e| panic!("{e}")),
    );
    assert_kept(&y, &f, &kept, "a write into the page read as empty");
}

/// Damaged content repair has to fill (empty columns read as five nodes) still reads within `MAX_NODES`, and a
/// write of that read keeps every element.
#[test]
fn fillers_past_max_nodes_still_validate() {
    let t = Instant::now();
    let y = YDoc::new();
    let f = y.get_or_insert_xml_fragment(FRAGMENT);
    let n = MAX_NODES / 5 + 1000;
    {
        let mut txn = y.transact_mut();
        for _ in 0..n {
            f.insert(&mut txn, 0, XmlElementPrelim::empty("columns"));
        }
    }
    let read = read_y(&y.transact(), &f);
    validate(read.to_json()).unwrap_or_else(|e| panic!("the read does not validate: {e}"));
    assert!(
        read.blocks().len() < n,
        "not every empty columns element fits once filled"
    );
    let sv = y.transact().state_vector();
    write_y(&mut y.transact_mut(), &f, &read);
    assert_eq!(
        y.transact().state_vector(),
        sv,
        "writing the read back changes nothing"
    );
    assert_eq!(f.len(&y.transact()) as usize, n);
    eprintln!(
        "filled columns: {} of {n} read, in {:?}",
        read.blocks().len(),
        t.elapsed()
    );
}
